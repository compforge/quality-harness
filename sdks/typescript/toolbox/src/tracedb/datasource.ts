import type { Client, DataSource } from "../datasource";
import type { TraceDBReader } from "./model";

/** Manages the resources required to query a TraceDBReader. */
export interface TraceDBClient extends Client {
  readonly reader: TraceDBReader;
}

/**
 * @spec A resolved Trace store supplies a reader through the shared client lifecycle.
 * @link docs/toolbox/database.md
 */
export type TraceDataSource = DataSource<TraceDBClient>;
