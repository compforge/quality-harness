import type { Lifecycle } from "./client.js";
import type { ClientKey } from "./client-key.js";
import type { ClientManager } from "./client-manager.js";

/** Construct without I/O. Initialization may borrow acyclic dependencies from the manager. */
export interface ClientFactory<C extends Lifecycle> {
  /** External cancellation reaches every client. During normal finalization ready clients stop in reverse readiness order. */
  createClient(clients: Pick<ClientManager, "get">, signal: AbortSignal): C;
}

/** A factory that also supports shared acquisition via ClientManager.get. */
export interface ClientProvider<C extends Lifecycle> extends ClientKey, ClientFactory<C> {}
