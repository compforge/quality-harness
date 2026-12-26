import type { Client } from "./client.js";
import type { ClientProvider } from "./client-provider.js";
import { traceAccess } from "./tracing.js";

interface Entry {
  id: number;
  pending: Promise<Client>;
  ready: boolean;
}

/**
 * @spec One root execution shares successful initialization per identity and closes clients at finalize.
 * @rule Failed cleanup poisons the identity and remains a root disposal error; it never permits retry.
 */
export class ClientManager {
  readonly #controller = new AbortController();
  readonly signal: AbortSignal;
  readonly #clients = new Map<string | symbol, Entry>();
  #sequence = 0;
  readonly #ready: { id: number; client: Client }[] = [];
  readonly #unclean = new Set<string | symbol>();
  readonly #cleanupErrors: unknown[] = [];
  #disposal?: Promise<void>;

  constructor(signal?: AbortSignal) {
    this.signal = signal ? AbortSignal.any([signal, this.#controller.signal]) : this.#controller.signal;
  }

  get<C extends Client>(provider: ClientProvider<C>): Promise<C> {
    return this.#acquire(provider.clientKey, provider);
  }

  /**
   * @spec Create a caller-owned client that can be disposed before this root scope ends.
   * @rule Dependencies acquired with get remain shared until root disposal; create never caches by identity.
   * @why Short-lived protocol clients borrow longer-lived transports. Root disposal remains an idempotent safety net.
   */
  create<C extends Client>(factory: Pick<ClientProvider<C>, "createClient">): Promise<C> {
    return this.#acquire(Symbol("owned client"), factory);
  }

  #acquire<C extends Client>(key: string | symbol, provider: Pick<ClientProvider<C>, "createClient">): Promise<C> {
    this.signal.throwIfAborted();
    const existing = this.#clients.get(key);
    if (existing) {
      return traceAccess("client.reuse", { clientId: existing.id, ready: existing.ready },
        () => existing.pending as Promise<C>, this.signal);
    }
    const id = ++this.#sequence;
    // Publish before construction so concurrent callers never dispatch a second provider.
    const pending = traceAccess("client.initialize", { clientId: id, shared: typeof key === "string" },
      () => Promise.resolve().then(async () => {
        this.signal.throwIfAborted();
        const client = provider.createClient(this, this.signal);
        try {
          await client.initialize();
          this.signal.throwIfAborted();
          entry.ready = true;
          this.#ready.push({ id, client });
          return client;
        } catch (error) {
          try { await traceAccess("client.dispose", { clientId: id, rollback: true }, () => client.dispose()); }
          catch (cleanup) {
            this.#unclean.add(key);
            this.#cleanupErrors.push(cleanup);
            throw new AggregateError([error, cleanup], "Client initialization and cleanup failed");
          }
          throw error;
        }
      }), this.signal);
    const entry: Entry = { id, pending, ready: false };
    this.#clients.set(key, entry);
    void pending.catch(() => {
      if (!this.#unclean.has(key) && this.#clients.get(key) === entry) this.#clients.delete(key);
    });
    return pending;
  }

  dispose(): Promise<void> {
    return this.#disposal ??= (async () => {
      this.#controller.abort(new Error("Client manager disposed"));
      await Promise.allSettled(Array.from(this.#clients.values(), entry => entry.pending));
      this.#clients.clear();
      // Dependencies must be acquired before their consumers initialize, so reverse readiness is safe.
      const errors = [...this.#cleanupErrors];
      for (const { id, client } of this.#ready.splice(0).reverse()) {
        try { await traceAccess("client.dispose", { clientId: id, rollback: false }, () => client.dispose()); }
        catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Client cleanup failed");
    })();
  }
}
