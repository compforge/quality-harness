import { AsyncLocalStorage } from "node:async_hooks";

export type AccessAttributes = Record<string, string | number | boolean>;

export interface AccessResult {
  readonly status: "ok" | "failed" | "cancelled";
  readonly durationMs: number;
  readonly errorCode?: number | string;
  readonly attributes: Readonly<AccessAttributes>;
}

/** Synchronous hooks. The caller owns span IDs, the outer parent and any persistence. */
export interface AccessTracer {
  startSpan(name: string, attributes: Readonly<AccessAttributes>, parentId?: string): string | undefined;
  endSpan(id: string, result: AccessResult): void;
}

const active = new AsyncLocalStorage<{ tracer: AccessTracer; parentId?: string }>();

/** Install a tracer only for this execution and its asynchronous descendants. */
export function withAccessTracer<T>(tracer: AccessTracer, work: () => T): T {
  return active.run({ tracer }, work);
}

function errorCode(error: unknown): number | string | undefined {
  if (!error || typeof error !== "object") return;
  const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
  if (typeof code === "number" && Number.isSafeInteger(code)) return code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
}

/**
 * @spec A span observes one invocation and returns its original promise, including shared in-flight work.
 * @rule Pass only diagnostic labels and counters. Never forward client identities, payloads or error messages.
 * @see {@link repo://docs/toolbox/observability.md}
 */
export function traceAccess<T>(name: string, attributes: Readonly<AccessAttributes>,
  work: (completion?: AccessAttributes) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const scope = active.getStore();
  if (!scope) return work();
  const { tracer } = scope;
  let id: string | undefined;
  try { id = tracer.startSpan(name, attributes, scope.parentId); }
  catch { return work(); }
  if (id === undefined) return work();

  const started = performance.now();
  const completion: AccessAttributes = {};
  const finish = (status: AccessResult["status"], error?: unknown) => {
    try {
      tracer.endSpan(id, { status, durationMs: performance.now() - started,
        errorCode: status === "failed" ? errorCode(error) : undefined, attributes: { ...completion } });
    } catch { /* Diagnostics cannot fail the operation or trigger a retry. */ }
  };
  const failed = (error: unknown) => finish(signal?.aborted && Object.is(error, signal.reason) ? "cancelled" : "failed", error);
  try {
    const pending = active.run({ tracer, parentId: id }, work, completion);
    void pending.then(() => finish("ok"), failed);
    return pending;
  } catch (error) {
    failed(error);
    throw error;
  }
}
