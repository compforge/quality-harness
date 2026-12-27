import { addressKey, type NetworkAddress, type Reachability } from "@compforge/harness-common";
import { raceSignal } from "race-signal";
import { ToolboxError } from "../errors";
import type { ConnectionAttempt } from "../connection/acquire";

export interface TcpObservation {
  /** A socket connected, even if the subsequent protocol handshake fails. */
  connected(): void;
  /** The local attempt timer expired while the socket was still connecting. */
  timedOut(): void;
}

type Observation = { state: "reachable" }
  | { state: "connecting"; done: Promise<void> }
  | { state: "unreachable"; retryAt: number; code: string };

type Entry = { id: number; observation?: Observation };

function networkFailure(error: unknown): string | undefined {
  const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  if (syscall !== "connect" || !code) return;
  if (["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"].includes(code)) return code;
}

/**
 * @spec A path owns its TCP evidence. Only the probe is shared, never a protocol session.
 * @case id=tcp_retry,desc=`Two borrowers arrive after cooldown`,expect=`One probes, each authenticates independently`
 * @see {@link repo://docs/common/access.md}
 */
export class TcpHealth {
  readonly #entries = new Map<string, Entry>();
  #sequence = 0;

  constructor(private readonly cooldownMs: number) {
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) throw new RangeError("Invalid TCP cooldown");
  }

  state(address: NetworkAddress): Reachability {
    const value = this.#entries.get(addressKey(address))?.observation;
    if (value?.state === "unreachable" && value.retryAt <= performance.now()) return "unknown";
    return value?.state ?? "unknown";
  }

  clear(): void { this.#entries.clear(); }

  async open<T>(address: NetworkAddress, attempt: ConnectionAttempt, dial: (feedback: TcpObservation) => Promise<T>): Promise<T> {
    const key = addressKey(address);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { id: ++this.#sequence };
      this.#entries.set(key, entry);
    }
    const { signal } = attempt;
    while (entry.observation?.state === "connecting") {
      attempt.observe?.({ targetId: entry.id, phase: "wait" });
      await raceSignal(entry.observation.done, signal);
    }
    signal.throwIfAborted();
    const previous = entry.observation;
    if (previous?.state === "unreachable" && previous.retryAt > performance.now()) {
      attempt.observe?.({ targetId: entry.id, phase: "cooldown", skipped: true,
        remainingMs: Math.ceil(previous.retryAt - performance.now()) });
      throw new ToolboxError("TCP path is cooling down", { kind: "connection_failed", code: previous.code });
    }
    attempt.observe?.({ targetId: entry.id, phase: "connect" });
    let release: (() => void) | undefined;
    if (previous?.state !== "reachable") {
      const done = new Promise<void>(resolve => { release = resolve; });
      entry.observation = { state: "connecting", done };
    }
    const current = entry.observation;
    let settled = false;
    const finish = (value?: Observation) => {
      if (settled) return;
      settled = true;
      if (entry.observation === current) entry.observation = value;
      release?.();
    };
    const connected = () => {
      if (signal.aborted) return;
      finish({ state: "reachable" });
      attempt.observe?.({ phase: "handshake" });
    };
    const failed = (code: string) => finish({ state: "unreachable", code, retryAt: performance.now() + this.cooldownMs });
    // A driver can finish long after its owner stopped waiting. Release the probe even in that case.
    const abort = () => queueMicrotask(() => finish(previous));
    signal.addEventListener("abort", abort, { once: true });
    try {
      const value = await dial({ connected, timedOut: () => {
        if (attempt.expired?.()) failed("ETIMEDOUT");
      } });
      connected();
      return value;
    } catch (error) {
      const code = networkFailure(error);
      if (!signal.aborted && code) failed(code);
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      finish(previous);
    }
  }
}
