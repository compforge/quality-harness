import { clientKey, type ClientProvider, type ClientManager } from "../client";
import type { Environment } from "@compforge/harness-common";
import { KubernetesAccess, type KubernetesAccessOptions } from "./access";
import type { ResourceLimits } from "./resources";

/** Cluster access is a client provider; the execution owns client lifetime. */
export class KubernetesEnvironment implements Environment, ClientProvider<KubernetesAccess> {
  readonly kind = "kubernetes";
  readonly clientKey: string;
  /** Deployment metadata only; not part of client reuse or access configuration. */
  readonly imageRegistry?: string;
  readonly #kube: KubernetesAccessOptions;
  readonly #limits: ResourceLimits;

  constructor(readonly name: string, kube: KubernetesAccessOptions & { imageRegistry?: string }, limits: ResourceLimits) {
    this.imageRegistry = kube.imageRegistry;
    // A structural environment object may carry names/IDs; only access fields key reuse.
    this.#kube = Object.freeze({
      namespace: kube.namespace, kubeconfig: kube.kubeconfig, context: kube.context,
      ...(kube.useCache && { useCache: true }),
    });
    this.#limits = Object.freeze({ ...limits });
    this.clientKey = clientKey("kubernetes-client", [this.#kube, this.#limits]);
  }

  createClient(_clients: Pick<ClientManager, "get">, signal: AbortSignal): KubernetesAccess {
    return new KubernetesAccess(this.#kube, signal, undefined, this.#limits);
  }
}
