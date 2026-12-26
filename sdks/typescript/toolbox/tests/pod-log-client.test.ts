import { expect, test } from "bun:test";
import { ClientManager, type LogCaptureOptions, type ClientProvider } from "@compforge/harness-common";
import { ConcurrencyPool } from "../src/concurrency";
import { LogByteBudget } from "../src/log";
import { PodLogDataSource, type PodLogAccess, type PodLogTarget } from "../src/kubernetes/pod/log/datasource";

const target: PodLogTarget = { namespace: "sample", pod: "worker", uid: "worker-uid", container: "app", containerId: "id" };
const options: LogCaptureOptions = { sinceTime: "2026-09-10T00:00:00Z", untilTime: "2026-09-10T01:00:00Z",
  maxBytes: 1024 * 1024, timeoutMs: 5000, onRecord: () => {} };

function fixture(maxBytes = 1024 * 1024) {
  const manager = new ClientManager();
  const pool = new ConcurrencyPool(2);
  const budget = new LogByteBudget(maxBytes);
  const reads: number[] = [];
  const closed: string[] = [];
  const environment = (clientKey: string): ClientProvider<PodLogAccess> => ({ clientKey, createClient: () => ({
    async initialize() {},
    async dispose() { closed.push(clientKey); },
    async get() { return { metadata: { uid: "worker-uid" }, status: { containerStatuses: [
      { name: "app", containerID: "id", lastState: { terminated: { containerID: "old" } } },
    ] } }; },
    async logs(_namespace, request) {
      reads.push(request.limitBytes!);
      expect(request.collectStdout).toBeFalse();
      return { ok: true, exitCode: 0, command: [], durationMs: 1, stdout: "", stderr: "", timedOut: false,
        captureStatus: "complete", bytesRead: 10, attempts: 1 };
    },
  }) });
  const source = (id: string) => new PodLogDataSource(environment(id), pool, budget);
  return { manager, source, reads, closed };
}

test("absolute window precision, namespace, instance and read options identify a snapshot", async () => {
  const { manager, source, reads } = fixture();
  try {
    const logs = await manager.get(source("first"));
    expect((await logs.capture(target, options)).readStarted).toBeTrue();
    expect((await logs.capture(target, { ...options, sinceTime: "2026-09-10T08:00:00+08:00" })).reused).toBeTrue();
    const variants: [PodLogTarget, LogCaptureOptions][] = [
      [{ ...target, namespace: "other" }, options],
      [{ ...target, previous: true, containerId: "old" }, options],
      [target, { ...options, sinceTime: "2026-09-10T00:00:00.000000001Z" }],
      [target, { ...options, untilTime: "2026-09-10T00:01:00Z" }],
      [target, { ...options, tail: 1 }], [target, { ...options, maxBytes: 200 }],
    ];
    for (const [instance, input] of variants) expect((await logs.capture(instance, input)).reused).toBeFalsy();
    expect(() => logs.capture({ ...target, uid: "" }, options)).toThrow("identity");
    expect(await logs.capture({ ...target, containerId: "restarted" }, options)).toMatchObject({ reason: "instance_changed", readStarted: false });
    expect(reads).toHaveLength(variants.length + 1);
  } finally { await manager.dispose(); }
});

test("clients share root capacity across environments without sharing snapshots or closing access", async () => {
  const { manager, source, reads, closed } = fixture(10);
  try {
    const a = await manager.get(source("a"));
    expect(await manager.get(source("a"))).toBe(a);
    const b = await manager.get(source("b"));
    expect(b).not.toBe(a);
    await a.capture(target, options);
    expect((await b.capture(target, options)).reason).toBe("total_byte_budget");
    expect(reads).toEqual([10]);
    expect((await a.capture(target, options)).reused).toBeTrue();
    expect(closed).toEqual([]);
  } finally { await manager.dispose(); await manager.dispose(); }
  expect(closed).toEqual(["b", "a"]);
});
