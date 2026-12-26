import { clientKey, type ClientProvider } from "@compforge/harness-common";
import type { KubernetesAccess } from "../kubernetes/access";
import { Transport } from "./lifecycle";
import type { Endpoint, TcpTransport, TransportPath } from "./index";
import { raceSignal } from "race-signal";
import type { ConnectionAttempt } from "../connection/acquire";
import { KubectlExecutor, type Executor, type KubectlOptions } from "../kubernetes/executor";
import { ServicePortForwarder } from "../kubernetes/service/port-forward";
import type { StartPortForward } from "../kubernetes/port-forward";

/**
 * @spec One manager-owned transport shares forwards across protocol clients in the same namespace.
 * @rule Cancelling a borrower does not stop a shared forward; root disposal releases it.
 * @see {@link component://docs/toolbox.md}
 */
export class ServicePortForwardTransport extends Transport implements TcpTransport {
  readonly kind = "tcp";
  readonly name = "port-forward";
  #initialization?: Promise<void>;
  #forwarder?: Pick<ServicePortForwarder, "forward" | "activeForwards">;
  #owned?: ServicePortForwarder;

  /** Borrow the environment's discovery snapshot and tunnels for the selected namespace. */
  static provider(environment: ClientProvider<Pick<KubernetesAccess, "initialize" | "dispose" | "forwarding">>,
    namespace: string): ClientProvider<ServicePortForwardTransport> {
    return {
      clientKey: clientKey("service-forward", { access: environment.clientKey, namespace }),
      createClient: (clients, signal) => new ServicePortForwardTransport({ namespace, signal }, {
        acquire: async () => (await clients.get(environment)).forwarding(namespace),
      }),
    };
  }

  constructor(private readonly options: KubectlOptions & { namespace: string; signal?: AbortSignal;
    onDiagnostic?: (line: string) => void }, private readonly dependencies?: {
      executor?: Executor; startForward?: StartPortForward; acquire?: () => ReturnType<KubernetesAccess["forwarding"]>;
    }) {
    super([], options.signal);
  }

  protected override paths(): readonly TransportPath[] { return [this]; }
  override initialize(): Promise<void> {
    this.signal.throwIfAborted();
    const pending = this.#initialization ??= (async () => {
      if (this.dependencies?.acquire) this.#forwarder = await this.dependencies.acquire();
      else {
        this.#owned = await ServicePortForwarder.create(this.dependencies?.executor ?? new KubectlExecutor(this.options),
          { ...this.options, signal: this.resourceSignal }, this.dependencies?.startForward);
        this.#forwarder = this.#owned;
      }
      this.signal.throwIfAborted();
    })();
    return raceSignal(pending, this.signal);
  }

  get activeForwards() { return this.#forwarder?.activeForwards ?? []; }

  async connect(endpoint: Endpoint, attempt?: ConnectionAttempt): Promise<Endpoint> {
    this.signal.throwIfAborted();
    const signal = attempt ? AbortSignal.any([this.signal, attempt.signal]) : this.signal;
    await raceSignal(this.initialize(), signal);
    const mapped = await raceSignal(this.#forwarder!.forward(endpoint), signal);
    return { host: mapped.host, port: mapped.port };
  }

  protected override async close(): Promise<void> {
    if (!this.dependencies?.acquire) await this.#initialization?.catch(() => {});
    await this.#owned?.dispose();
  }
}
