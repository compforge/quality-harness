import { traceAccess } from "@compforge/harness-common";
import { raceSignal } from "race-signal";
import { TimeoutError, ToolboxError } from "../errors";
import type { TransportPath } from "./index";
import { Transport } from "./lifecycle";

export interface PodRunOptions { stdin: string; timeoutMs: number; signal: AbortSignal }
export type PodRunner = (command: readonly string[], options: PodRunOptions) => Promise<string>;

/**
 * @spec A borrowed runner executes one argv in a host-selected container. Only stdin carries request data.
 * @rule Never retry an execution. A cancelled wait cannot prove the remote process stopped.
 * @link docs/toolbox/transport.md
 */
abstract class PodTransport extends Transport {
  constructor(private readonly exec: PodRunner, signal?: AbortSignal) { super([], signal); }

  protected async execute(command: readonly string[], input: unknown, timeoutMs: number, caller?: AbortSignal) {
    this.signal.throwIfAborted();
    caller?.throwIfAborted();
    if (!Array.isArray(command) || command.some(arg => typeof arg !== "string" || arg.includes("\0")) || !command[0]?.trim() ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new ToolboxError("Expected Pod argv and a positive timeout in milliseconds", { kind: "invalid_argument" });
    }
    let stdin: string;
    try {
      stdin = JSON.stringify(input);
      if (stdin === undefined) throw new TypeError();
    } catch {
      throw new ToolboxError("Pod input must be JSON serializable", { kind: "invalid_argument" });
    }
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.signal, deadline.signal, ...(caller ? [caller] : [])]);
    const timer = setTimeout(() => deadline.abort(new TimeoutError("Pod command timed out")), timeoutMs);
    try {
      return await traceAccess("pod-command.run", { timeoutMs }, () => {
        signal.throwIfAborted();
        return raceSignal(this.exec([...command], { stdin, timeoutMs, signal }), signal);
      }, signal);
    } finally { clearTimeout(timer); }
  }
}

export class PodCommandTransport extends PodTransport {
  readonly kind = "command";
  readonly name = "pod-command";
  protected override paths(): readonly TransportPath[] { return [this]; }
  run(command: readonly string[], input: unknown, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    return this.execute(command, input, timeoutMs, signal);
  }
}

export class PodPythonTransport extends PodTransport {
  readonly kind = "python";
  readonly name = "pod-python";
  constructor(exec: PodRunner, private readonly python = "python", signal?: AbortSignal) { super(exec, signal); }
  protected override paths(): readonly TransportPath[] { return [this]; }
  run(script: string, input: unknown, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    return this.execute([this.python, "-c", script], input, timeoutMs, signal);
  }
}
