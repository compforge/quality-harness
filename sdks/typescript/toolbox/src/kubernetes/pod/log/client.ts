import { clientKey, type LogClient, type LogCaptureOptions, type LogCaptureResult } from "@compforge/harness-common";
import { LogCaptureSession, logTimestampNanos } from "../../../log/index";
import type { KubernetesAccess } from "../../access";
export type PodLogAccess = Pick<KubernetesAccess, "initialize" | "dispose" | "get" | "logs">;

export interface PodLogTarget {
  readonly namespace: string;
  readonly pod: string;
  readonly uid: string;
  readonly container: string;
  readonly containerId: string;
  readonly previous?: boolean;
}

/** Verify both boundaries because the Pod log API addresses containers by name. */
async function sameInstance(access: PodLogAccess, target: PodLogTarget, signal?: AbortSignal) {
  const pod = await access.get({ apiVersion: "v1", resource: "pods", namespace: target.namespace, name: target.pod }, { signal });
  const status = pod.status as { containerStatuses?: {
    name: string; containerID?: string; lastState?: { terminated?: { containerID?: string } };
  }[] } | undefined;
  const container = status?.containerStatuses?.find(item => item.name === target.container);
  const id = target.previous ? container?.lastState?.terminated?.containerID : container?.containerID;
  return pod.metadata?.uid === target.uid && id === target.containerId;
}

export class PodLogClient implements LogClient<PodLogTarget> {
  #access?: PodLogAccess;

  constructor(private readonly session: LogCaptureSession, private readonly acquire: () => Promise<PodLogAccess>) {}

  async initialize(): Promise<void> {
    this.#access = await this.acquire();
    await this.session.initialize();
  }

  capture(input: PodLogTarget, options: LogCaptureOptions): Promise<LogCaptureResult> {
    if (!this.#access) throw new Error("Pod log client is not initialized");
    const { namespace, pod, uid, container, containerId, previous = false } = input;
    if (![namespace, pod, uid, container, containerId].every(value => value?.trim())) throw new Error("Incomplete Pod log identity");
    const target = { namespace, pod, uid, container, containerId, previous };
    return this.session.capture(clientKey("pod-instance", target), options, bounded => this.#read(target, bounded));
  }

  async #read(target: PodLogTarget, options: LogCaptureOptions): Promise<LogCaptureResult> {
    const access = this.#access!;
    let bytesRead = 0;
    let readStarted = false;
    try {
      if (!await sameInstance(access, target, options.signal)) {
        return { captureStatus: "unavailable", reason: "instance_changed", bytesRead, readStarted };
      }
      options.signal?.throwIfAborted();
      readStarted = true;
      const result = await access.logs(target.namespace, {
        pod: target.pod, container: target.container, previous: target.previous,
        sinceTime: options.sinceTime, untilTime: options.untilTime, tail: options.tail,
        limitBytes: options.maxBytes, collectStdout: false,
        onLine: line => {
          const split = line.indexOf(" ");
          const stamp = split < 0 ? line : line.slice(0, split);
          if (logTimestampNanos(stamp) === undefined) {
            options.onRecord({ message: line });
          } else options.onRecord({ timestamp: stamp, message: split < 0 ? "" : line.slice(split + 1) });
        },
      }, options.signal);
      bytesRead = result.bytesRead;
      if (result.captureStatus !== "unavailable" && !await sameInstance(access, target, options.signal)) {
        return { captureStatus: "unavailable", reason: "instance_changed", bytesRead, readStarted };
      }
      return { captureStatus: result.captureStatus, reason: result.reason, bytesRead, readStarted };
    } catch (error) {
      if (options.signal?.aborted) return { captureStatus: "unavailable", reason: "cancelled", bytesRead, readStarted };
      return { captureStatus: "unavailable", reason: error instanceof Error ? error.message : String(error), bytesRead, readStarted };
    }
  }

  dispose() { return this.session.dispose(); }
}
