import { LogDataSource, clientKey, type ClientProvider, type ClientManager } from "@compforge/harness-common";
import type { ConcurrencyPool } from "../../../concurrency";
import { PodLogClient, type PodLogAccess, type PodLogTarget } from "./client";
import { LogCaptureSession, type LogByteBudget } from "../../../log";

export type { PodLogAccess, PodLogTarget } from "./client";
export { PodLogClient } from "./client";

/** Access and limits identify the client. A Pod incarnation identifies a single capture. */
export class PodLogDataSource extends LogDataSource<PodLogTarget, PodLogClient> {
  readonly kind = "kubernetes_pod_log";
  readonly clientKey: string;
  constructor(
    private readonly access: ClientProvider<PodLogAccess>,
    private readonly pool: ConcurrencyPool,
    private readonly budget: LogByteBudget,
  ) {
    super();
    this.clientKey = clientKey("pod-log", { access: access.clientKey, concurrency: pool.concurrency, maxTotalBytes: budget.maxBytes });
  }

  createClient(clients: Pick<ClientManager, "get">, signal: AbortSignal): PodLogClient {
    return new PodLogClient(new LogCaptureSession(this.pool, this.budget, signal), () => clients.get(this.access));
  }
}
