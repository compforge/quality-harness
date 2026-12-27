import { traceAccess, type AccessAttributes } from "@compforge/harness-common";
import { raceSignal } from "race-signal";
import type { ClientLifecycle } from "../datasource";
import { TimeoutError, ToolboxError } from "../errors";

export interface ConnectionAttempt {
  readonly signal: AbortSignal;
  /** Remaining mapping + handshake budget, not a fresh timeout for each phase. */
  remainingMs(): number;
  /** Report the effective route before a handshake that may itself time out. */
  mapped?(transport: string): void;
  observe?(attributes: AccessAttributes): void;
  /** Distinguish local connection deadlines from cancellation by a borrower. */
  expired?(): boolean;
}

export interface Acquisition<R, C> {
  name: string;
  connectTimeoutMs: number;
  acquireTimeoutMs?: number;
  signal?: AbortSignal;
  open(route: R, attempt: ConnectionAttempt): Promise<{ connection: C; transport: string }>;
  close(connection: C): void | Promise<void>;
  /** Undefined means terminal; authentication and protocol errors must not change route. */
  retryReason(error: unknown): string | undefined;
  onRoute?: ClientLifecycle["onRoute"];
  /** Owner tracks late completion through its rollback, not only the initial open promise. */
  onPending?: (pending: Promise<unknown>) => void;
}

/**
 * @spec One acquisition owns ordered attempts and a deadline covering mapping and handshake.
 * @spec Cancellation keeps its original reason; a late successful connection is closed, never published.
 * @rule Only connection preparation enters this function. Commands and queries must never be replayed.
 * @why Protocol adapters own partial handles and error classification; all protocols share the same lifecycle.
 * @see {@link repo://docs/toolbox/transport.md}
 * @case id=connection_mapping_cancel,desc=`Cancel while mapping a route`,expect=`Acquisition exits without a late handshake`
 */
export function acquireConnection<R extends { readonly name: string }, C>(
  routes: readonly R[], options: Acquisition<R, C>,
): Promise<C> {
  const budget = options.acquireTimeoutMs ?? options.connectTimeoutMs * routes.length;
  return traceAccess("transport.acquire", { operation: options.name, routes: routes.length, timeoutMs: budget },
    () => tryRoutes(routes, options, budget), options.signal);
}

async function tryRoutes<R extends { readonly name: string }, C>(
  routes: readonly R[], options: Acquisition<R, C>, budget: number,
): Promise<C> {
  if (!routes.length) throw new ToolboxError(`${options.name} requires a transport`, { kind: "invalid_argument" });
  if ([options.connectTimeoutMs, budget].some(value => !Number.isFinite(value) || value <= 0 || value > 2_147_483_647)) {
    throw new ToolboxError(`${options.name} timeouts must be positive milliseconds within timer range`, { kind: "invalid_argument" });
  }
  options.signal?.throwIfAborted();
  const timeout = new AbortController();
  const timedOut = (message: string) => new TimeoutError(message);
  const deadline = performance.now() + budget;
  const timer = setTimeout(() => timeout.abort(timedOut(`${options.name} timed out after ${budget}ms`)), budget);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  let reason: string | undefined;
  try {
    for (const [index, route] of routes.entries()) {
      if (performance.now() >= deadline) timeout.abort(timedOut(`${options.name} timed out after ${budget}ms`));
      signal.throwIfAborted();
      const attempt = new AbortController();
      const started = performance.now();
      const end = Math.min(deadline, started + options.connectTimeoutMs);
      const expire = () => attempt.abort(timedOut(`${options.name} attempt timed out (${route.name})`));
      const attemptTimer = setTimeout(expire, Math.max(1, Math.ceil(end - performance.now())));
      const attemptSignal = AbortSignal.any([signal, attempt.signal]);
      const context: ConnectionAttempt = {
        signal: attemptSignal,
        expired: () => !options.signal?.aborted && (attempt.signal.aborted || timeout.signal.aborted),
        remainingMs: () => {
          if (performance.now() >= end) expire();
          attemptSignal.throwIfAborted();
          return Math.max(1, Math.ceil(end - performance.now()));
        },
      };
      let candidate: { connection: C; transport: string } | undefined;
      let discarded = false;
      const discard = async () => {
        if (!candidate || discarded) return;
        discarded = true;
        await options.close(candidate.connection);
      };
      let result: { connection: C; transport: string };
      try {
        result = await traceAccess("connection.attempt", {
          route: route.name, attempt: index + 1, timeoutMs: Math.ceil(end - started),
        }, completion => {
          if (completion) {
            completion.phase = "mapping";
            context.observe = attributes => { Object.assign(completion, attributes); };
            const mappingStarted = performance.now();
            context.mapped = transport => {
              completion.transport = transport;
              completion.phase = "handshake";
              completion.mappingMs = performance.now() - mappingStarted;
            };
          }
          const prepared = options.open(route, context).then(async value => {
            candidate = value;
            if (attemptSignal.aborted) {
              await discard();
              attemptSignal.throwIfAborted();
            }
            if (completion) completion.transport = value.transport;
            return value;
          });
          options.onPending?.(prepared);
          // The span follows the caller's wait. A late native connection belongs to rollback.
          return raceSignal(prepared, attemptSignal);
        }, options.signal);
      } catch (failure) {
        // Cancellation can win after open resolved but before its result was delivered.
        try { await discard(); }
        catch (cleanup) { throw new AggregateError([failure, cleanup], "Connection acquisition and cleanup failed", { cause: failure }); }
        signal.throwIfAborted();
        const error = attemptSignal.aborted ? attemptSignal.reason : failure;
        reason = options.retryReason(error);
        if (reason === undefined || index === routes.length - 1) throw error;
        continue;
      } finally { clearTimeout(attemptTimer); }
      try {
        attemptSignal.throwIfAborted();
        options.onRoute?.({ transport: result.transport, reason });
        attemptSignal.throwIfAborted();
        return result.connection;
      } catch (error) {
        try { await discard(); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "Connection publication and cleanup failed", { cause: error }); }
        throw error;
      }
    }
    throw new Error("Connection routes exhausted");
  } finally { clearTimeout(timer); }
}
