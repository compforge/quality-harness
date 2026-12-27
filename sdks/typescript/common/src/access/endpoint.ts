import { isIP } from "node:net";
import type { Identity } from "../identity.js";
import type { Workload } from "../system/workload.js";

export interface NetworkAddress {
  readonly host: string;
  readonly port: number;
}

/** Address after mapping. An override for TLS never changes the logical Endpoint identity. */
export interface DialEndpoint extends NetworkAddress {
  readonly servername?: string;
}

/** Logical address. Credentials, paths, query strings and forwarded ports never participate. */
export interface Endpoint extends NetworkAddress, Identity {
  readonly scheme: string;
  readonly secure: boolean;
}

export interface EndpointDeclaration {
  readonly name?: string;
  readonly description?: string;
  readonly workload?: Workload;
  readonly endpoint: Endpoint;
}

/** @spec Within one transport, different protocols can share a TCP address without sharing sessions. */
export function addressKey({ host, port }: NetworkAddress): string {
  const normalized = isIP(host) === 6 ? new URL(`http://[${host}]`).hostname.slice(1, -1) : host.toLowerCase();
  return JSON.stringify([normalized, port]);
}

export function endpointId(endpoint: Omit<Endpoint, "id">): string {
  return JSON.stringify([endpoint.scheme.toLowerCase(), addressKey(endpoint), endpoint.secure]);
}
