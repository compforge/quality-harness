import { KubernetesExecTransport } from "./exec-transport";
import type { PodLogRequest } from "./pod/log/types";
import type { Client } from "../client";
import { KubectlExecutor, type Executor, type ExecTarget, type RunOptions } from "./executor";
import { startPortForward } from "./port-forward";
import { ServicePortForwarder } from "./service/port-forward";
import type { KubernetesEndpoint } from "./endpoint";
import type { Workload, WorkloadInstance } from "@compforge/harness-common";
import type { SyncedCollection } from "./resource-cache";
import { resourcePath } from "./resources";
import type { ResourceCacheQuery, ResourceAccess, ResourceLimits, ResourceRef, ResourceListQuery, ResourceRequestOptions, NamespaceResources } from "./resources";
import { KubernetesResourceTransport, type KubernetesConnectionOptions } from "./resource-transport";
import { resolveWorkload } from "./workload";
import { KubernetesError } from "../errors";

export interface KubernetesAccessOptions extends KubernetesConnectionOptions {
  namespace: string;
  /** Keep complete list queries synchronized via WATCH. Defaults to direct API reads. */
  useCache?: boolean;
}

type ExecOptions = RunOptions & ({ lifetime?: "operation" } | { lifetime: "transport"; signal: AbortSignal });

/** Owns cluster transports; protocol callers borrow this client without closing it. */
export class KubernetesAccess implements Client {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal;
  readonly #executors = new Map<string, Executor>();
  readonly #forwarders = new Map<string, Promise<ServicePortForwarder>>();
  readonly #operations = new Set<Promise<unknown>>();
  readonly #caches = new Map<string, SyncedCollection>();
  #disposal?: Promise<void>;
  #exec?: KubernetesExecTransport;
  readonly #injectedExecutor?: Executor;
  readonly #resources?: ResourceAccess;
  #transport?: KubernetesResourceTransport;

  constructor(private readonly kube: KubernetesAccessOptions, signal?: AbortSignal, executor?: Executor,
    private readonly resourceLimits: ResourceLimits = { timeoutMs: 30_000, concurrency: 4, maxBytes: 8 * 1024 * 1024 },
    resources?: ResourceAccess) {
    this.#injectedExecutor = executor;
    this.signal = signal ? AbortSignal.any([signal, this.#controller.signal]) : this.#controller.signal;
    if (executor) this.#executors.set(kube.namespace, executor);
    this.#resources = resources;
  }

  async initialize(): Promise<void> { this.signal.throwIfAborted(); }

  /** environment is a stable target ID from the caller's registry, not access configuration. */
  resolveWorkload(workload: Workload, environment: string): Promise<WorkloadInstance[]> {
    return this.#track(() => {
      const namespace = workload.namespace ?? this.kube.namespace;
      if (!namespace.trim()) throw new KubernetesError("Workload namespace is required", { kind: "invalid_argument" });
      if (!environment.trim()) throw new KubernetesError("Environment identity is required", { kind: "invalid_argument" });
      return resolveWorkload(this, workload, namespace, environment);
    });
  }

  #resourceAccess(): ResourceAccess {
    return this.#resources ?? this.#api();
  }

  #api() {
    return this.#transport ??= new KubernetesResourceTransport(this.kube, this.signal, this.resourceLimits);
  }

  #executor(namespace: string): Executor {
    let executor = this.#executors.get(namespace);
    if (!executor) { executor = new KubectlExecutor({ ...this.kube, namespace }); this.#executors.set(namespace, executor); }
    return executor;
  }

  #track<T>(work: () => T | Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    const pending = Promise.resolve().then(() => { this.signal.throwIfAborted(); return work(); });
    this.#operations.add(pending);
    void pending.then(() => this.#operations.delete(pending), () => this.#operations.delete(pending));
    return pending;
  }

  #options(options?: RunOptions): RunOptions {
    return { ...options, signal: options?.signal ? AbortSignal.any([this.signal, options.signal]) : this.signal };
  }

  /**
   * @spec Resource operations return API objects and structured errors, sharing one root HTTP transport.
   * @rule Namespace views borrow the root lifecycle; reads never fall back to command execution.
   * @see {@link repo://docs/toolbox/kubernetes.md}
   */
  get(ref: ResourceRef, options?: ResourceRequestOptions) {
    return this.#track(() => this.#resourceAccess().get(
      { ...ref, namespace: ref.namespace ?? this.kube.namespace }, this.#options(options)));
  }

  list(query: ResourceListQuery, options?: ResourceRequestOptions) {
    return this.#list({ ...query, namespace: query.namespace ?? this.kube.namespace }, options);
  }

  #list(query: ResourceListQuery, options?: ResourceRequestOptions) {
    return this.#track(() => {
      const request = this.#options(options);
      request.signal?.throwIfAborted();
      const access = this.#resourceAccess();
      if (!this.kube.useCache || !this.#transport || access !== this.#transport || query.limit !== undefined || query.continue !== undefined) {
        return access.list(query, request);
      }
      if (options?.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
        throw new KubernetesError("Resource timeout must be a positive integer", { kind: "invalid_argument" });
      }
      const key = collectionKey(query);
      let cache = this.#caches.get(key);
      if (!cache) {
        cache = this.#transport.cache({ ...query });
        this.#caches.set(key, cache);
      }
      return cache.list(request);
    });
  }

  /** Explicit root scope for Nodes and all-namespace lists; no default namespace is inserted.
   * @spec This view borrows root transport, cancellation and cleanup just like namespace views.
   */
  clusterResources(): ResourceAccess {
    return {
      get: (ref, options) => this.#track(() => this.#resourceAccess().get(ref, this.#options(options))),
      list: (query, options) => this.#list(query, options),
    };
  }

  inNamespace(namespace: string): NamespaceResources {
    if (!namespace.trim()) throw new KubernetesError("Namespace is required", { kind: "invalid_argument" });
    return {
      get: (ref, options) => this.get({ ...ref, namespace }, options),
      list: (query, options) => this.list({ ...query, namespace }, options),
    };
  }
  logs(namespace: string, request: PodLogRequest, signal?: AbortSignal) {
    return this.#track(() => this.#api().logs(namespace, request,
      signal ? AbortSignal.any([this.signal, signal]) : this.signal));
  }

  // @spec A relay owns its live control stream and listener. Cancelling a request must not tear down either.
  // @see {@link repo://docs/toolbox/transport.md}
  exec(namespace: string, target: ExecTarget, command: string[], options?: ExecOptions) {
    return this.#track(() => {
      const request = options?.lifetime === "transport"
        ? { ...options, signal: AbortSignal.any([this.#controller.signal, options.signal]) }
        : this.#options(options);
      if (this.#injectedExecutor && namespace === this.kube.namespace) return this.#injectedExecutor.exec(target, command, request);
      this.#exec ??= new KubernetesExecTransport(this.kube, this.#controller.signal, this.resourceLimits);
      return this.#exec.exec(namespace, target, command, request);
    });
  }
  /** A relay owns its dedicated listener. It cannot share or invalidate a Service tunnel. */
  openPodForward(namespace: string, pod: string, remotePort: number, options: { signal: AbortSignal; timeoutMs: number }) {
    return this.#track(() => startPortForward({ ...this.kube, namespace, target: { kind: "pod", name: pod },
      remotePort, timeoutMs: options.timeoutMs, signal: AbortSignal.any([this.#controller.signal, options.signal]) }));
  }

  /** Namespace-scoped borrowers cannot close shared tunnels. */
  forwarding(namespace: string): Promise<Pick<ServicePortForwarder, "activeForwards" | "forward">> {
    return this.#track(async () => {
      if (!namespace.trim()) throw new KubernetesError("Forward namespace is required", { kind: "invalid_argument" });
      let pending = this.#forwarders.get(namespace);
      if (!pending) {
        pending = ServicePortForwarder.create(this.#executor(namespace), { ...this.kube, namespace, signal: this.#controller.signal });
        this.#forwarders.set(namespace, pending);
        void pending.catch(() => { if (this.#forwarders.get(namespace) === pending) this.#forwarders.delete(namespace); });
      }
      const forwarder = await pending;
      this.signal.throwIfAborted();
      return forwarder;
    });
  }
  forward(namespace: string, target: KubernetesEndpoint) {
    return this.#track(async () => (await this.forwarding(namespace)).forward(target));
  }

  dispose(): Promise<void> {
    return this.#disposal ??= (async () => {
      this.#controller.abort(new Error("Kubernetes client disposed"));
      await Promise.allSettled([...this.#operations, ...Array.from(this.#caches.values(), cache => cache.dispose())]);
      this.#caches.clear();
      const results = await Promise.allSettled([...this.#forwarders.values()].map(async pending => {
        const forwarder = await pending.catch(() => undefined);
        await forwarder?.dispose();
      }));
      this.#forwarders.clear();
      this.#transport?.dispose();
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Kubernetes client cleanup failed");
    })();
  }
}

function collectionKey(query: ResourceCacheQuery): string {
  return JSON.stringify([resourcePath(query), query.labelSelector || "", query.fieldSelector || ""]);
}
