import { clientKey, type ClientProvider } from "@compforge/harness-common";
import { ManagedTcpTransport, type TcpPath, type DialEndpoint } from "./tcp";
import { isIP } from "node:net";
import { serviceIdentity } from "../kubernetes/service/index";
import type { ResourceAccess, ResourceRequestOptions } from "../kubernetes/resources";
import { Transport } from "./lifecycle";
import type { ConnectionAttempt } from "../connection/acquire";
export { Transport } from "./lifecycle";
export type { TcpObservation } from "./reachability";
export * from "./tcp";

export class DirectTransport extends ManagedTcpTransport {
  constructor(scope = "local", signal?: AbortSignal, cooldownMs?: number) {
    super(clientKey("direct", scope), signal, cooldownMs);
  }

  static provider(scope = "local", cooldownMs = 30_000): ClientProvider<DirectTransport> {
    return {
      clientKey: clientKey("direct", { scope, cooldownMs }),
      createClient: (_, signal) => new DirectTransport(scope, signal, cooldownMs),
    };
  }

  readonly name = "direct";
  #service?: { name: string; namespace: string; ip: string };

  /** @spec Resolve a declared Service once per route. Only its dial host changes. */
  static async forService(kube: Pick<ResourceAccess, "get">, service: { name: string; namespace: string },
    options?: ResourceRequestOptions): Promise<DirectTransport> {
    const { namespace, name } = service;
    const resource = await kube.get({ apiVersion: "v1", resource: "services", namespace, name }, options);
    const transport = new DirectTransport(clientKey("service-ip", { service, ip: resource.spec?.clusterIP }), options?.signal);
    const ip = resource.spec?.clusterIP;
    if (typeof ip === "string" && isIP(ip)) transport.#service = { namespace, name, ip };
    return transport;
  }

  async connect(endpoint: DialEndpoint, attempt?: ConnectionAttempt): Promise<DialEndpoint> {
    this.signal.throwIfAborted();
    attempt?.signal.throwIfAborted();
    this.setState("ready");
    const service = this.#service;
    if (!service || isIP(endpoint.host)) return endpoint;
    const identity = serviceIdentity(endpoint.host, service.namespace);
    if (identity?.name !== service.name || identity.namespace !== service.namespace) return endpoint;
    return { ...endpoint, host: service.ip, servername: endpoint.servername ?? endpoint.host };
  }
}

/** The supplied forwarder owns port allocation and cleanup; external endpoints may stay direct. */
export class PortForwardTransport extends ManagedTcpTransport {
  readonly name = "port-forward";
  constructor(private readonly forward: (endpoint: DialEndpoint, attempt?: ConnectionAttempt) => Promise<DialEndpoint>,
    private readonly release?: () => void | Promise<void>, signal?: AbortSignal, identity?: string) { super(identity, signal); }
  connect(endpoint: DialEndpoint, attempt?: ConnectionAttempt): Promise<DialEndpoint> {
    this.signal.throwIfAborted();
    attempt?.signal.throwIfAborted();
    this.setState("ready");
    return this.forward(endpoint, attempt);
  }
  protected override async close(): Promise<void> { await this.release?.(); }
}

export interface PodRunOptions { stdin: string; timeoutMs: number }
export type PodRunner = (command: readonly string[], options: PodRunOptions) => Promise<string>;

/** A Python-capable Pod path. Protocol code supplies the script; the host enforces access. */
export class PodPythonTransport extends Transport {
  readonly kind = "python";
  readonly name = "pod-python";
  constructor(private readonly exec: PodRunner, private readonly python = "python") { super(); }
  protected override paths(): readonly TransportPath[] { return [this]; }
  run(script: string, input: unknown, timeoutMs: number): Promise<string> {
    this.signal.throwIfAborted();
    return this.exec([this.python, "-c", script], { stdin: JSON.stringify(input), timeoutMs });
  }
}

export type TransportPath = TcpPath | PodPythonTransport;

/** Only failure to establish a connection permits a route change; never replay protocol operations. */
export function isConnectionNetworkError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return ["ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH",
    "EADDRNOTAVAIL", "ENOTFOUND", "EAI_AGAIN"].includes(String(error.code));
}

export { PodRelayTransport, type PodRelayOptions } from "./pod-relay";
export { ServicePortForwardTransport } from "./service-port-forward";
