import { addressKey, clientKey, traceAccess, type ClientProvider } from "@compforge/harness-common";
import { KubernetesError, TimeoutError } from "../errors";
import type { KubernetesAccess } from "../kubernetes/access";

import { KubectlExecutor, type Executor, type ExecTarget, type KubectlOptions } from "../kubernetes/executor";
import { startPortForward, type PortForward, type StartPortForward } from "../kubernetes/port-forward";
import { ManagedTcpTransport, type DialEndpoint } from "./tcp";
import { raceSignal } from "race-signal";
import type { ConnectionAttempt } from "../connection/acquire";
import { POD_RELAY_SCRIPT } from "./pod-relay-script";

type RelayAccess = Pick<KubernetesAccess, "initialize" | "dispose" | "list" | "exec" | "openPodForward">;

export interface PodRelayOptions extends KubectlOptions {
  namespace: string;
  /** Restrict eligible existing Pods without coupling callers to the relay runtime. */
  selector?: string;
  startupTimeoutMs: number;
  connectTimeoutMs: number;
  maxConnections: number;
  maxTargets: number;
  maxCandidatePods: number;
  signal?: AbortSignal;
  discoveryCooldownMs?: number;
}
interface RelayPod { target: ExecTarget; executable: string }
interface Pending { resolve(value: number): void; reject(error: unknown): void }
interface RawPod {
  metadata?: { name?: string; deletionTimestamp?: string };
  status?: { phase?: string; containerStatuses?: { name: string; ready: boolean }[] };
}

/** Execution-scoped TCP transport borrowed by all Service clients; only its root owner disposes it.
 * Python is private. Requires list pods, pods/exec and pods/portforward, never pods/create.
 */
export class PodRelayTransport extends ManagedTcpTransport {
  readonly name = "pod-relay";
  readonly #signal: AbortSignal;
  #access?: RelayAccess;
  readonly #executor?: Executor;
  readonly #startForward: StartPortForward;
  readonly #targets = new Map<string, Promise<DialEndpoint>>();
  readonly #pending = new Map<number, Pending>();
  readonly #forwards: PortForward[] = [];
  readonly #exits: Promise<number>[] = [];
  #startup?: Promise<RelayPod>;
  #execution?: Promise<unknown>;
  #input?: ReadableStreamDefaultController<Uint8Array>;
  #heartbeat?: ReturnType<typeof setInterval>;
  #failure?: Error;
  #retryAt = Infinity;
  #disposal?: Promise<void>;
  #sequence = 0;

  static provider(environment: ClientProvider<RelayAccess>,
    options: Omit<PodRelayOptions, "kubeconfig" | "context" | "signal">): ClientProvider<PodRelayTransport> {
    return {
      clientKey: clientKey("pod-relay", { access: environment.clientKey, options }),
      createClient: (clients, signal) => new PodRelayTransport({ ...options, signal }, {
        identity: clientKey("pod-relay", { access: environment.clientKey, namespace: options.namespace, selector: options.selector }),
        acquire: () => clients.get(environment),
      }),
    };
  }

  constructor(private readonly options: PodRelayOptions, dependencies?: {
    identity?: string; executor?: Executor; startForward?: StartPortForward; acquire?: () => Promise<RelayAccess>;
  }) {
    super(dependencies?.identity ?? clientKey("pod-relay", { kubeconfig: options.kubeconfig, context: options.context,
      namespace: options.namespace, selector: options.selector }), options.signal);
    for (const key of ["startupTimeoutMs", "connectTimeoutMs", "maxConnections", "maxTargets", "maxCandidatePods"] as const) {
      if (!Number.isSafeInteger(options[key]) || options[key] <= 0) throw new Error(`${key} must be a positive integer`);
    }
    if (!Number.isFinite(options.discoveryCooldownMs ?? 0) || (options.discoveryCooldownMs ?? 0) < 0) {
      throw new RangeError("Invalid relay discovery cooldown");
    }
    this.#acquire = dependencies?.acquire;
    if (!this.#acquire) this.#executor = dependencies?.executor ?? new KubectlExecutor(options);
    this.#startForward = dependencies?.startForward ?? startPortForward;
    this.#signal = this.resourceSignal;
    this.#signal.addEventListener("abort", this.#onAbort, { once: true });
  }
  readonly #acquire?: () => Promise<RelayAccess>;
  protected override async prepare(): Promise<void> {
    this.signal.throwIfAborted();
    this.#access ??= await this.#acquire?.();
    this.#check();
  }
  #exec(target: ExecTarget, command: string[], options: Parameters<RelayAccess["exec"]>[3]) {
    return this.#access ? this.#access.exec(this.options.namespace, target, command, options)
      : this.#executor!.exec(target, command, options);
  }
  #check(): void { this.#signal.throwIfAborted(); if (this.#failure) throw this.#failure; }
  #onAbort = () => { this.#fail(new Error("Pod relay aborted")); };
  #fail(error: Error): void {
    this.setState("unavailable");
    this.#failure ??= error;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    if (this.#input) { try { this.#input.close(); } catch { /* exec may already have closed stdin */ } }
    this.#input = undefined;
    for (const pending of this.#pending.values()) pending.reject(this.#failure);
    this.#pending.clear();
    for (const forward of this.#forwards.splice(0)) forward.stop();
  }
  async #candidates(): Promise<RawPod[]> {
    if (this.#access) {
      const list = await this.#access.list({ apiVersion: "v1", resource: "pods", namespace: this.options.namespace,
        fieldSelector: "status.phase=Running", labelSelector: this.options.selector },
      { signal: this.#signal, timeoutMs: this.options.startupTimeoutMs });
      return list.items as RawPod[];
    }
    const command = ["get", "pods", "--field-selector=status.phase=Running", "-o", "json"];
    if (this.options.selector) command.push("-l", this.options.selector);
    const listed = await this.#executor!.run(command, { timeoutMs: this.options.startupTimeoutMs, signal: this.#signal });
    if (!listed.ok) throw new Error("Cannot discover an existing Pod for relay");
    return (JSON.parse(listed.stdout) as { items: RawPod[] }).items;
  }
  #probe(target: ExecTarget, candidate: number, executable: string, timeoutMs: number): Promise<boolean> {
    return traceAccess("pod-relay.probe", { candidate, executable }, async attrs => {
      try {
        const probe = await this.#exec(target,
          [executable, "-c", "import asyncio,sys; assert sys.version_info >= (3, 8); print('relay-ready')"],
          { timeoutMs, signal: this.#signal });
        if (attrs && probe.exitCode !== null) attrs.exitCode = probe.exitCode;
        if (probe.timedOut) throw new TimeoutError("Pod relay probe timed out");
        const eligible = probe.ok && probe.stdout.trim() === "relay-ready";
        if (attrs) attrs.eligible = eligible;
        return eligible;
      } catch (error) {
        this.#check();
        if (attrs && error instanceof KubernetesError) attrs.kind = error.kind;
        throw error;
      }
    }, this.#signal);
  }
  /**
   * @spec Only readiness probes can move to another candidate. All probes share one startup budget.
   * @case id=relay_probe_failure,desc=`One container rejects exec`,expect=`Another ready container starts the shared relay`
   * @see {@link repo://docs/toolbox/transport.md}
   */
  async #select(): Promise<RelayPod> {
    const deadline = performance.now() + this.options.startupTimeoutMs;
    const pods = (await this.#candidates())
      .filter(pod => pod.status?.phase === "Running" && !pod.metadata?.deletionTimestamp)
      .sort((a, b) => (a.metadata?.name ?? "").localeCompare(b.metadata?.name ?? ""))
      .slice(0, this.options.maxCandidatePods);
    let lastFailure: KubernetesError | undefined;
    let candidate = 0;
    for (const pod of pods) {
      if (!pod.metadata?.name) continue;
      for (const container of pod.status?.containerStatuses ?? []) {
        if (!container.ready) continue;
        const target = { pod: pod.metadata.name, container: container.name };
        candidate++;
        for (const executable of ["python3", "python"]) {
          this.#check();
          const timeoutMs = Math.floor(deadline - performance.now());
          if (timeoutMs <= 0) throw new TimeoutError("Pod relay discovery timed out");
          try {
            const ready = await this.#probe(target, candidate, executable, timeoutMs);
            if (ready) return { target, executable };
          } catch (error) {
            this.#check();
            if (!(error instanceof KubernetesError)) throw error;
            // Exec can return a bare 500 before an interpreter starts. Only the bounded readiness
            // probe may try a different executable. Never retry a running helper or a user command.
            const probeRejected = error.kind === "operation_failed" && error.code === 500;
            if (!probeRejected && !["connection_failed", "connection_lost", "resource_not_found", "invalid_response"].includes(error.kind)) throw error;
            lastFailure = error;
            if (!probeRejected && error.kind !== "invalid_response") break;
          }
        }
      }
    }
    if (lastFailure) throw lastFailure;
    throw new Error("No eligible existing Pod can run the TCP relay");
  }
  async #start(): Promise<RelayPod> {
    this.setState("initializing");
    const pod = await this.#select();
    this.#check();
    const input = new ReadableStream<Uint8Array>({ start: controller => { this.#input = controller; } });
    let ready!: () => void;
    let rejectReady!: (error: unknown) => void;
    const readiness = new Promise<void>((resolve, reject) => { ready = resolve; rejectReady = reject; });
    let buffered = "";
    const config = { connectTimeoutMs: this.options.connectTimeoutMs, maxConnections: this.options.maxConnections,
      maxTargets: this.options.maxTargets, leaseMs: 30_000 };
    this.#execution = this.#exec(pod.target,
      [pod.executable, "-u", "-c", POD_RELAY_SCRIPT, JSON.stringify(config)], {
        lifetime: "transport", stdin: input, signal: this.#signal, timeoutMs: 2_147_483_647, collectStdout: false,
        onStdout: chunk => {
          buffered += chunk;
          if (buffered.length > 65_536) { this.#fail(new Error("Pod relay control response exceeded limit")); return; }
          while (buffered.includes("\n")) {
            const end = buffered.indexOf("\n");
            const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
            try {
              const response = JSON.parse(line) as { ready?: boolean; id?: number; port?: number };
              if (response.ready) ready();
              else if (response.id !== undefined) {
                const pending = this.#pending.get(response.id);
                this.#pending.delete(response.id);
                if (Number.isInteger(response.port) && response.port! > 0 && response.port! <= 65535) pending?.resolve(response.port!);
                else pending?.reject(new Error("Pod relay listener unavailable"));
              }
            } catch { this.#fail(new Error("Invalid Pod relay control response")); }
          }
        },
      }).then(() => {
        const error = new Error("Pod relay execution ended"); rejectReady(error); this.#fail(error);
      }, () => {
        const error = new Error("Pod relay execution failed"); rejectReady(error); this.#fail(error);
      });
    // Lease expiry bounds remote cleanup when the API connection disappears without EOF.
    this.#heartbeat = setInterval(() => {
      try { this.#send({ heartbeat: true }); } catch { this.#fail(new Error("Pod relay control channel closed")); }
    }, 5_000);
    const timer = setTimeout(() => rejectReady(new Error("Pod relay startup timed out")), this.options.startupTimeoutMs);
    try { await readiness; this.#check(); this.setState("ready"); return pod; } finally { clearTimeout(timer); }
  }
  #send(value: unknown): void {
    this.#check();
    if (!this.#input) throw new Error("Pod relay control channel unavailable");
    this.#input.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`));
  }
  /**
   * @spec Only a failed shared mapping releases its slot. A cancelled waiter leaves the mapping running.
   * @case id=relay_mapping_retry,desc=`Forward fails at capacity`,expect=`A later connect shares one fresh mapping`
   * @see {@link repo://docs/toolbox/transport.md}
   */
  connect(endpoint: DialEndpoint, attempt?: ConnectionAttempt): Promise<DialEndpoint> {
    this.signal.throwIfAborted();
    attempt?.signal.throwIfAborted();
    // Only discovery can restart without cleaning up a running helper.
    if (this.#failure && performance.now() >= this.#retryAt && !this.#targets.size) {
      this.#failure = undefined;
      this.#startup = undefined;
      this.#retryAt = Infinity;
    }
    this.#check();
    if (!endpoint.host || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
      return Promise.reject(new Error("Invalid relay endpoint"));
    }
    const key = addressKey(endpoint);
    let pending = this.#targets.get(key);
    if (!pending) {
      if (this.#targets.size >= this.options.maxTargets) return Promise.reject(new Error("Pod relay target limit reached"));
      const startup = this.#startup ??= this.#start().catch(error => {
        if (!this.#input && !this.#execution && error instanceof KubernetesError &&
          ["operation_failed", "connection_failed", "connection_lost", "resource_not_found", "invalid_response"].includes(error.kind)) {
          this.#retryAt = performance.now() + (this.options.discoveryCooldownMs ?? 30_000);
        }
        this.#fail(error instanceof Error ? error : new Error("Pod relay startup failed"));
        throw error;
      });
      const id = ++this.#sequence;
      pending = traceAccess("pod-relay.map", { mappingId: id }, () => this.#connect(endpoint, startup, id), this.#signal)
        .catch(error => {
          this.#releaseListener(id);
          this.#targets.delete(key);
          throw error;
        });
      this.#targets.set(key, pending);
    }
    return raceSignal(pending, attempt ? AbortSignal.any([this.signal, attempt.signal]) : this.signal);
  }
  #releaseListener(id: number): void {
    // The helper processes release before the next listen, even if the port reply arrived late.
    if (this.#failure || !this.#input) return;
    try { this.#send({ id, release: true }); }
    catch { this.#fail(new Error("Pod relay control channel closed")); }
  }
  async #connect(endpoint: DialEndpoint, startup: Promise<RelayPod>, id: number): Promise<DialEndpoint> {
    const pod = await startup;
    this.#check();
    const remotePort = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id); reject(new Error("Pod relay listener timed out"));
      }, this.options.startupTimeoutMs);
      this.#pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try { this.#send({ id, host: endpoint.host, port: endpoint.port }); }
      catch (error) { this.#pending.get(id)?.reject(error); this.#pending.delete(id); }
    });
    this.#check();
    const limits = { timeoutMs: this.options.startupTimeoutMs, signal: this.#signal };
    const forwarded = this.#access
      ? await this.#access.openPodForward(this.options.namespace, pod.target.pod, remotePort, limits)
      : await this.#startForward({ ...this.options, target: { kind: "pod", name: pod.target.pod }, remotePort, ...limits });
    if (!forwarded.ok || !forwarded.value) throw new Error("Pod relay port-forward unavailable");
    if (forwarded.value.exited) this.#exits.push(forwarded.value.exited);
    try { this.#check(); } catch (error) { forwarded.value.stop(); throw error; }
    this.#forwards.push(forwarded.value);
    return { host: "127.0.0.1", port: forwarded.value.localPort };
  }
  protected override close(): Promise<void> {
    return this.#disposal ??= (async () => {
      this.#fail(new Error("Pod relay disposed"));
      await Promise.allSettled(this.#targets.values());
      const completed = await Promise.allSettled([this.#execution, ...this.#exits]);
      this.#signal.removeEventListener("abort", this.#onAbort);
      this.#targets.clear();
      const errors = completed.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Pod relay cleanup failed");
    })();
  }
}
