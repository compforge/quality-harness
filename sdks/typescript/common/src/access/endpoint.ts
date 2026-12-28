import { isIP } from "node:net";
import type { Identity } from "../identity.js";

export interface NetworkAddress {
  readonly host: string;
  readonly port: number;
}

/** Address after mapping. An override for TLS never changes the logical Endpoint identity. */
export interface DialEndpoint extends NetworkAddress {
  readonly servername?: string;
}

/**
 * @spec Only scheme, normalized host, port and encryption participate in identity.
 * @why Consumers can describe different uses of the same logical endpoint.
 */
export interface Endpoint extends NetworkAddress, Identity {
  readonly scheme: string;
  readonly secure: boolean;
  readonly name?: string;
  readonly description?: string;
}

/** @spec Within one transport, different protocols can share a TCP address without sharing sessions. */
export function addressKey({ host, port }: NetworkAddress): string {
  const normalized = isIP(host) === 6 ? new URL(`http://[${host}]`).hostname.slice(1, -1) : host.toLowerCase();
  return JSON.stringify([normalized, port]);
}

export function endpointId(endpoint: Omit<Endpoint, "id">): string {
  return JSON.stringify([endpoint.scheme.toLowerCase(), addressKey(endpoint), endpoint.secure]);
}
