import type { NetworkAddress, DialEndpoint, Endpoint, Reachability, Transport as TransportContract } from "@compforge/harness-common";
import { Transport } from "./lifecycle";
import type { TransportPath } from "./index";
import type { ConnectionAttempt } from "../connection/acquire";
import { TcpHealth, type TcpObservation } from "./reachability";

export type { DialEndpoint } from "@compforge/harness-common";

/** A borrowed mapping adapter can be used without transferring ownership to the client. */
export interface TcpPath {
  readonly kind: "tcp";
  readonly name: string;
  connect(endpoint: DialEndpoint, attempt?: ConnectionAttempt): Promise<DialEndpoint>;
}

export interface TcpTransport extends TcpPath, TransportContract {
  reachability(endpoint: NetworkAddress): Reachability;
}

export abstract class ManagedTcpTransport extends Transport implements TcpTransport {
  readonly kind = "tcp";
  abstract readonly name: string;
  abstract connect(endpoint: DialEndpoint, attempt?: ConnectionAttempt): Promise<DialEndpoint>;
  readonly #health: TcpHealth;
  constructor(identity?: string, signal?: AbortSignal, cooldownMs = 30_000) {
    super([], signal, identity);
    this.#health = new TcpHealth(cooldownMs);
  }
  reachability(endpoint: NetworkAddress): Reachability { return this.#health.state(endpoint); }
  protected override paths(): readonly TransportPath[] { return [this]; }
  override dispose(): Promise<void> { this.#health.clear(); return super.dispose(); }

  /** Sharing a local tunnel does not prove the remote TCP peer is reachable. */
  static async open<C>(path: TcpPath, target: Endpoint, attempt: ConnectionAttempt,
    dial: (endpoint: DialEndpoint, feedback?: TcpObservation) => Promise<C>) {
    const mapped = await path.connect({ host: target.host, port: target.port }, attempt);
    attempt.signal.throwIfAborted();
    const direct = mapped.host === target.host && mapped.port === target.port;
    const transport = direct ? "direct" : path.name;
    attempt.mapped?.(transport);
    const connection = path instanceof ManagedTcpTransport && direct
      ? await path.#health.open(target, attempt, feedback => dial(mapped, feedback))
      : await dial(mapped);
    return { connection, transport };
  }
}
