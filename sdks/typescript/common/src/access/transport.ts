import type { Identity } from "../identity.js";
import type { Lifecycle } from "./client.js";

/** Resource readiness is independent of reachability of a particular address. */
export type TransportState = "idle" | "initializing" | "ready" | "unavailable" | "disposed";
export type Reachability = "unknown" | "connecting" | "reachable" | "unreachable";

export interface Transport extends Identity, Lifecycle {
  readonly state: TransportState;
}
