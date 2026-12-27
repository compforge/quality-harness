import { clientKey, type Transport as TransportContract, type TransportState } from "@compforge/harness-common";
import { raceSignal } from "race-signal";
import { randomUUID } from "node:crypto";
import { acquireConnection, type Acquisition } from "../connection/acquire";
import type { TransportPath } from "./index";

/**
 * @spec A transport selects and prepares access paths; protocol establishment is supplied by the client.
 * @rule Borrowed routes are never disposed by their consumers. Register resource-owning routes with ClientManager.
 * @see {@link repo://docs/toolbox/transport.md}
 */
export class Transport implements TransportContract {
  #state: TransportState = "idle";
  #initialization?: Promise<void>;
  readonly #identity: string;
  id(): string { return this.#identity; }
  get state(): TransportState { return this.#state; }
  protected setState(state: TransportState): void {
    if (this.#state !== "disposed") this.#state = state;
  }
  readonly #controller = new AbortController();
  /** Root cancellation stops borrowers; only this transport's disposal tears down shared resources. */
  protected readonly resourceSignal = this.#controller.signal;
  readonly signal: AbortSignal;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #cleanupErrors: unknown[] = [];
  #disposal?: Promise<void>;

  constructor(private readonly candidates: readonly TransportPath[] = [], signal?: AbortSignal, identity?: string) {
    // Opaque adapters cannot prove equivalence. Only share them by explicit provider identity.
    this.#identity = identity ?? clientKey("paths", candidates.length
      ? candidates.map(path => "id" in path && typeof path.id === "function" ? path.id() : randomUUID()) : randomUUID());
    this.signal = signal ? AbortSignal.any([signal, this.#controller.signal]) : this.#controller.signal;
  }

  protected paths(): readonly TransportPath[] { return this.candidates; }
  protected async prepare(): Promise<void> {}

  initialize(): Promise<void> {
    this.signal.throwIfAborted();
    if (!this.#initialization) {
      this.setState("initializing");
      this.#initialization = this.prepare().then(() => {
        this.signal.throwIfAborted();
        this.setState("ready");
      }).catch(error => {
        this.setState("unavailable");
        throw error;
      });
    }
    // Root cancellation unblocks ClientManager.get so rollback can stop the owned discovery.
    return raceSignal(this.#initialization, this.signal);
  }

  /** Internal handshake collaboration: only establishment errors can select another path. */
  acquire<C>(options: Acquisition<TransportPath, C>): Promise<C> {
    this.signal.throwIfAborted();
    const signal = options.signal ? AbortSignal.any([options.signal, this.signal]) : this.signal;
    return acquireConnection(this.paths(), {
      ...options, signal,
      onPending: pending => {
        this.#pending.add(pending);
        void pending.then(() => this.#pending.delete(pending), () => this.#pending.delete(pending));
      },
      close: async connection => {
        try { await options.close(connection); }
        catch (error) { this.#cleanupErrors.push(error); throw error; }
      },
    });
  }

  protected async close(): Promise<void> {}

  dispose(): Promise<void> {
    return this.#disposal ??= (async () => {
      this.setState("disposed");
      this.#controller.abort(new Error("Transport disposed"));
      const errors: unknown[] = [];
      await this.#initialization?.catch(() => {});
      try { await this.close(); } catch (error) { errors.push(error); }
      await Promise.allSettled([...this.#pending]);
      errors.push(...this.#cleanupErrors);
      if (errors.length) throw new AggregateError(errors, "Transport cleanup failed");
    })();
  }
}
