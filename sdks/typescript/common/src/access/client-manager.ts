import type { Lifecycle } from "./client.js";
import type { ClientFactory, ClientProvider } from "./client-provider.js";
import { traceAccess } from "./tracing.js";

interface Entry {
  id: number;
  controller: AbortController;
  pending: Promise<Lifecycle>;
  ready: boolean;
}

/**
 * @spec Within one root, get shares initialization by clientKey and finalize closes the clients.
 * @rule Failed cleanup blocks retries for that key and remains a root disposal error.
 */
export class ClientManager {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal;
  readonly #clients = new Map<string | symbol, Entry>();
  #sequence = 0;
  readonly #ready: { id: number; controller: AbortController; client: Lifecycle }[] = [];
  readonly #unclean = new Set<string | symbol>();
  readonly #cleanupErrors: unknown[] = [];
  #disposal?: Promise<void>;

  constructor(private readonly parent?: AbortSignal) {
    this.signal = parent ? AbortSignal.any([parent, this.#controller.signal]) : this.#controller.signal;
  }

  get<C extends Lifecycle>(provider: ClientProvider<C>): Promise<C> {
    return this.#acquire(provider.clientKey, provider);
  }

  /**
   * @spec Create a caller-owned client that can be disposed before this root scope ends.
   * @rule Dependencies acquired with get remain shared until root disposal; create never caches by identity.
   * @why Short-lived protocol clients borrow longer-lived transports. Root disposal remains an idempotent safety net.
   */
  create<C extends Lifecycle>(factory: ClientFactory<C>): Promise<C> {
    return this.#acquire(Symbol("owned client"), factory);
  }

  #acquire<C extends Lifecycle>(key: string | symbol, provider: ClientFactory<C>): Promise<C> {
    this.signal.throwIfAborted();
    const existing = this.#clients.get(key);
    if (existing) {
      return traceAccess("client.reuse", { clientId: existing.id, ready: existing.ready },
        () => existing.pending as Promise<C>, this.signal);
    }
    const id = ++this.#sequence;
    const controller = new AbortController();
    const signal = this.parent ? AbortSignal.any([this.parent, controller.signal]) : controller.signal;
    // Publish before construction so concurrent callers never dispatch a second provider.
    const pending = traceAccess("client.initialize", { clientId: id, shared: typeof key === "string" },
      () => Promise.resolve().then(async () => {
        this.signal.throwIfAborted();
        const client = provider.createClient(this, signal);
        try {
          await client.initialize();
          this.signal.throwIfAborted();
          entry.ready = true;
          this.#ready.push({ id, controller, client });
          return client;
        } catch (error) {
          controller.abort(error);
          try { await traceAccess("client.dispose", { clientId: id, rollback: true }, () => client.dispose()); }
          catch (cleanup) {
            this.#unclean.add(key);
            this.#cleanupErrors.push(cleanup);
            throw new AggregateError([error, cleanup], "Client initialization and cleanup failed");
          }
          throw error;
        }
      }), this.signal);
    const entry: Entry = { id, controller, pending, ready: false };
    this.#clients.set(key, entry);
    void pending.catch(() => {
      if (!this.#unclean.has(key) && this.#clients.get(key) === entry) this.#clients.delete(key);
    });
    return pending;
  }

  dispose(): Promise<void> {
    return this.#disposal ??= (async () => {
      // @spec Stop admission and unfinished initialization first. A ready dependency must outlive its consumers.
      // @see {@link repo://docs/common/access.md}
      this.#controller.abort(new Error("Client manager disposed"));
      for (const entry of this.#clients.values()) {
        if (!entry.ready) entry.controller.abort(this.signal.reason);
      }
      await Promise.allSettled(Array.from(this.#clients.values(), entry => entry.pending));
      this.#clients.clear();
      // Dependencies must be acquired before their consumers initialize, so reverse readiness is safe.
      const errors = [...this.#cleanupErrors];
      for (const { id, controller, client } of this.#ready.splice(0).reverse()) {
        controller.abort(this.signal.reason);
        try { await traceAccess("client.dispose", { clientId: id, rollback: false }, () => client.dispose()); }
        catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Client cleanup failed");
    })();
  }
}
