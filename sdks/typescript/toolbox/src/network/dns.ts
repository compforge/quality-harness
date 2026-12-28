import type { Endpoint, NetworkAddress } from "@compforge/harness-common";
import { isIP } from "node:net";
import type { ConnectivityExecutor } from "./connectivity.js";
import { NetworkEndpoint, validateEndpoint, type EndpointInput } from "./endpoint.js";
import { DNS_SCRIPT } from "./dns-script.js";

export interface DnsProbeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** UDP by default. System uses the executor's getaddrinfo, which can also consult local sources. */
  transport?: "udp" | "tcp" | "system";
  recordType?: "A" | "AAAA";
  /** An explicit IP and port query the exact host without applying local search suffixes. */
  resolver?: NetworkAddress;
}

export interface DnsProbeResult {
  target: Endpoint;
  transport: NonNullable<DnsProbeOptions["transport"]>;
  recordType: NonNullable<DnsProbeOptions["recordType"]>;
  resolver?: NetworkAddress;
  /** Executor-local /etc/resolv.conf at probe time, when readable. May include comments and internal names. */
  resolvConf?: string;
  resolvConfTruncated?: true;
  elapsedMs: number;
  attempts: { name: string; error?: string }[];
  status: "passed" | "failed";
  addresses: string[];
  error?: string;
}

function validName(host: string): boolean {
  const name = host.replace(/\.$/, "");
  return name.length <= 253 && name.split(".").every(label => /^[a-z0-9_-]{1,63}$/i.test(label));
}

function validResolver(value: NetworkAddress): boolean {
  return !!value && typeof value.host === "string" && isIP(value.host) !== 0
    && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535;
}

// An executor can return valid JSON for a different query. Bind the observation to this request.
function readAttempts(attempts: DnsProbeResult["attempts"], host: string, exact: boolean, passed: boolean) {
  const bare = host.replace(/\.$/, "");
  if (!Array.isArray(attempts) || !attempts.length || attempts.length > (exact ? 1 : 7)) {
    throw new Error("Invalid DNS probe attempts");
  }
  return attempts.map((attempt, index) => {
    const { name, error } = attempt ?? {};
    if (typeof name !== "string" || !validName(name) ||
      (name !== bare && name !== host && (exact || !name.startsWith(bare + ".")))) {
      throw new Error("Unexpected DNS query name");
    }
    const last = index === attempts.length - 1;
    if (last && passed) {
      if (error !== undefined) throw new Error("Conflicting DNS probe result");
      return { name };
    }
    if (typeof error !== "string" || !/^[A-Z0-9_]{1,40}$/.test(error)
      || (!last && error !== "NXDOMAIN" && error !== "NODATA")) throw new Error("Invalid DNS probe error");
    return { name, error };
  });
}

/**
 * @spec Resolve only the endpoint hostname inside the selected executor. No application connection is opened.
 * @rule DNS replies and socket errors are evidence. Missing tools, resolver configuration and invalid output throw.
 * @why A system lookup may hide the errno or use a local hosts file. Direct probes keep UDP and TCP independent.
 */
export async function probeDns(target: EndpointInput, execute: ConnectivityExecutor,
  options: DnsProbeOptions): Promise<DnsProbeResult> {
  const { timeoutMs, signal, transport = "udp", recordType = "A", resolver } = options;
  signal?.throwIfAborted();
  validateEndpoint(target);
  const endpoint = new NetworkEndpoint(target);
  if (!validName(endpoint.host) || isIP(endpoint.host.replace(/\.$/, ""))) throw new Error("DNS probe requires a hostname");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("DNS timeout must be positive");
  if (!["udp", "tcp", "system"].includes(transport) || !["A", "AAAA"].includes(recordType)) throw new Error("Invalid DNS query options");
  if (resolver !== undefined && (transport === "system" || !validResolver(resolver))) throw new Error("Expected a DNS resolver IP and port for UDP or TCP");
  const stdin = JSON.stringify({ host: endpoint.host, timeoutMs, transport, recordType,
    resolver: resolver && { host: resolver.host, port: resolver.port } });
  const raw = await execute(["python3", "-c", DNS_SCRIPT], { stdin, timeoutMs, signal });
  signal?.throwIfAborted();
  const result = JSON.parse(raw) as Pick<DnsProbeResult,
    "addresses" | "attempts" | "elapsedMs" | "resolver" | "resolvConf" | "resolvConfTruncated">;
  const server = result?.resolver;
  if (!result || !Number.isFinite(result.elapsedMs) || result.elapsedMs < 0
    || (result.resolvConf !== undefined && (typeof result.resolvConf !== "string" || result.resolvConf.length > 8192))
    || (result.resolvConfTruncated !== undefined && (result.resolvConfTruncated !== true || result.resolvConf === undefined))
    || (transport === "system" ? server !== undefined : !server || !validResolver(server))
    || (resolver && (server?.host !== resolver.host || server.port !== resolver.port))
    || !Array.isArray(result.addresses) || result.addresses.length > 8
    || result.addresses.some(address => typeof address !== "string" || isIP(address) !== (recordType === "A" ? 4 : 6))) {
    throw new Error("Invalid DNS probe result");
  }
  const exact = transport === "system" || !!resolver || endpoint.host.endsWith(".");
  const attempts = readAttempts(result.attempts, endpoint.host, exact, result.addresses.length > 0);
  const error = attempts.at(-1)!.error;
  return { target: endpoint, transport, recordType, elapsedMs: result.elapsedMs, attempts, addresses: result.addresses,
    ...(result.resolvConf !== undefined && { resolvConf: result.resolvConf }),
    ...(result.resolvConfTruncated && { resolvConfTruncated: true }),
    ...(server && { resolver: { host: server.host, port: server.port } }),
    ...(error ? { status: "failed", error } : { status: "passed" }) };
}
