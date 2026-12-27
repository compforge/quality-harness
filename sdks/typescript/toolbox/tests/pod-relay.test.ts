import { expect, spyOn, test } from "bun:test";
import { createConnection, createServer, type Server } from "node:net";
import { once } from "node:events";
import { withAccessTracer, type AccessResult } from "@compforge/harness-common";
import { KubernetesError, kubernetesHttpError } from "../src/errors";
import { ClientManager } from "../src/client-manager";
import { PodRelayTransport, type PodRelayOptions } from "../src/transport";
import { runArgv, type Executor, type ExecResult } from "../src/kubernetes/executor";
import { KubernetesAccess } from "../src/kubernetes/access";
import * as forwards from "../src/kubernetes/port-forward";
import type { StartPortForward } from "../src/kubernetes/port-forward";
import { POD_RELAY_SCRIPT } from "../src/transport/pod-relay-script";

const options: PodRelayOptions = { namespace: "test", startupTimeoutMs: 3000, connectTimeoutMs: 1000,
  maxConnections: 4, maxTargets: 4, maxCandidatePods: 4 };
const ok = (stdout = ""): ExecResult => ({ ok: true, stdout, stderr: "", exitCode: 0, durationMs: 0, timedOut: false, command: [] });
function fixture(overrides: Partial<PodRelayOptions> = {}) {
  let discoveries = 0, probes = 0, launches = 0, forwards = 0, stops = 0;
  const remote = new AbortController();
  const executor: Executor = {
    run: async command => {
      discoveries++;
      expect(command.slice(0, 2)).toEqual(["get", "pods"]);
      return ok(JSON.stringify({ items: [{ metadata: { name: "helper" }, status: { phase: "Running",
        containerStatuses: [{ name: "app", ready: true }] } }] }));
    },
    exec: async (target, command, opts) => {
      expect(target).toEqual({ pod: "helper", container: "app" });
      if (!command.includes(POD_RELAY_SCRIPT)) { probes++; return ok("relay-ready\n"); }
      launches++;
      return runArgv(command, { ...opts, signal: opts?.signal ? AbortSignal.any([opts.signal, remote.signal]) : remote.signal });
    },
  };
  const startForward: StartPortForward = async args => {
    forwards++;
    expect(args.target).toEqual({ kind: "pod", name: "helper" });
    return { ok: true, value: { target: args.target!, localPort: args.remotePort, command: [], stop: () => { stops++; } } };
  };
  return { relay: new PodRelayTransport({ ...options, ...overrides }, { executor, startForward }), executor, startForward,
    remote, stats: () => ({ discoveries, probes, launches, forwards, stops }) };
}
async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return (server.address() as { port: number }).port;
}
async function exchange(port: number, payload: Buffer): Promise<Buffer> {
  const socket = createConnection({ host: "127.0.0.1", port });
  socket.setTimeout(3000, () => socket.destroy(new Error("test socket timed out")));
  const chunks: Buffer[] = [];
  let size = 0;
  const response = new Promise<Buffer>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("data", chunk => {
      chunks.push(chunk); size += chunk.length;
      if (size === payload.length) resolve(Buffer.concat(chunks));
    });
  });
  try { await once(socket, "connect"); socket.write(payload); return await response; }
  finally { socket.destroy(); }
}

test("one execution shares one relay across services and coalesces target initialization", async () => {
  const a = createServer(socket => socket.pipe(socket));
  const b = createServer(socket => socket.pipe(socket));
  const [portA, portB] = await Promise.all([listen(a), listen(b)]);
  const f = fixture();
  const clients = new ClientManager();
  let factories = 0;
  const source = { clientKey: "transport:cluster-a:test", createClient: () => { factories++; return f.relay; } };
  try {
    const [chat, hibot] = await Promise.all([clients.get(source), clients.get(source)]);
    expect(chat).toBe(hibot);
    const [first, same, second] = await Promise.all([
      chat.connect({ host: "127.0.0.1", port: portA }), hibot.connect({ host: "127.0.0.1", port: portA }),
      hibot.connect({ host: "127.0.0.1", port: portB }),
    ]);
    expect(first).toEqual(same);
    const payload = Buffer.alloc(1024 * 1024, 0xa7);
    const echoed = await exchange(first.port, payload);
    expect(echoed.length).toBe(payload.length);
    expect(echoed.equals(payload)).toBe(true);
    expect(await exchange(second.port, Buffer.from("another db"))).toEqual(Buffer.from("another db"));
    expect(factories).toBe(1);
    expect(f.stats()).toEqual({ discoveries: 1, probes: 1, launches: 1, forwards: 2, stops: 0 });
  } finally { await clients.dispose(); a.close(); b.close(); }
  expect(f.stats().stops).toBe(2);
  await clients.dispose();
  expect(f.stats().stops).toBe(2);
  expect(() => f.relay.connect({ host: "127.0.0.1", port: portA })).toThrow();
});

test("a failed mapping frees both target slots and concurrent retries share one forward", async () => {
  const f = fixture();
  const stable = { host: "first.test", port: 3306 };
  const target = { host: "second.test", port: 3306 };
  let attempts = 0;
  const relay = new PodRelayTransport({ ...options, maxTargets: 2 }, {
    executor: f.executor,
    startForward: async args => {
      attempts++;
      if (attempts === 2) return { ok: false, reason: "temporary failure" };
      return f.startForward(args);
    },
  });
  try {
    const existing = await relay.connect(stable);
    const failed = await Promise.allSettled([relay.connect(target), relay.connect(target)]);
    expect(failed.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(attempts).toBe(2);
    expect(await relay.connect(stable)).toEqual(existing);
    const [first, second] = await Promise.all([relay.connect(target), relay.connect(target)]);
    expect(first).toEqual(second);
    expect(attempts).toBe(3);
    expect(f.stats().launches).toBe(1);
    expect(f.stats().stops).toBe(0);
  } finally {
    await relay.dispose();
    await f.relay.dispose();
  }
  expect(f.stats().stops).toBe(2);
});

test("cancelling one mapping waiter keeps the shared forward for other borrowers", async () => {
  const f = fixture({ maxTargets: 1 });
  const target = { host: "db.test", port: 3306 };
  const controller = new AbortController();
  try {
    const cancelled = f.relay.connect(target, { signal: controller.signal, remainingMs: () => 1000 });
    const other = f.relay.connect(target);
    controller.abort(new Error("borrower stopped"));
    await expect(cancelled).rejects.toThrow("borrower stopped");
    expect(await f.relay.connect(target)).toEqual(await other);
    expect(f.stats().forwards).toBe(1);
  } finally { await f.relay.dispose(); }
});

test("target budget is shared across callers and input stays out of command strings", async () => {
  const f = fixture({ maxTargets: 1 });
  try {
    await f.relay.connect({ host: "not-a-shell-$(echo-test)", port: 3306 });
    await expect(f.relay.connect({ host: "second", port: 3306 })).rejects.toThrow("target limit");
  } finally { await f.relay.dispose(); }
});

test("relay process death invalidates all cached endpoints and closes forwards", async () => {
  const f = fixture();
  await f.relay.connect({ host: "localhost", port: 3306 });
  f.remote.abort();
  for (let i = 0; i < 100 && f.stats().stops === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(f.stats().stops).toBe(1);
  expect(() => f.relay.connect({ host: "localhost", port: 3306 })).toThrow("execution ended");
  await f.relay.dispose();
});

test("missing eligible runtime fails without creating a Pod", async () => {
  const f = fixture();
  const executor: Executor = { ...f.executor, exec: async () => ({ ...ok(), ok: false, exitCode: 127 }) };
  const relay = new PodRelayTransport(options, { executor });
  try { await expect(relay.connect({ host: "db", port: 3306 })).rejects.toThrow("No eligible"); }
  finally { await relay.dispose(); await f.relay.dispose(); }
});

test("dispose during pending forward stops a late forward before returning it", async () => {
  const f = fixture();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void;
  let stopped = 0;
  const forward: StartPortForward = async args => {
    entered(); await new Promise<void>(resolve => { finish = resolve; });
    return { ok: true, value: { target: args.target!, localPort: args.remotePort, command: [], stop: () => { stopped++; } } };
  };
  const relay = new PodRelayTransport(options, { executor: f.executor, startForward: forward });
  const connection = relay.connect({ host: "localhost", port: 3306 });
  const rejected = connection.catch(error => error);
  await started;
  const disposal = relay.dispose();
  finish();
  const [error] = await Promise.all([rejected, disposal]);
  expect(error).toBeInstanceOf(Error);
  expect(stopped).toBe(1);
  await f.relay.dispose();
});

test("remote lease expires without heartbeat even while stdin remains open", async () => {
  const input = new ReadableStream<Uint8Array>({});
  const result = await runArgv(["python3", "-u", "-c", POD_RELAY_SCRIPT,
    JSON.stringify({ maxConnections: 1, maxTargets: 1, connectTimeoutMs: 100, leaseMs: 100 })],
    { stdin: input, timeoutMs: 3000 });
  expect(result.ok).toBe(true);
  expect(result.stdout).toContain('"ready": true');
  expect(result.durationMs).toBeLessThan(2000);
});

test("a managed relay uses its environment for discovery, exec and its own Pod listener", async () => {
  const f = fixture();
  const root = new ClientManager();
  const env = { clientKey: "sample", createClient: () => ({
    async initialize() {}, async dispose() {},
    async list() { return JSON.parse((await f.executor.run(["get", "pods"])).stdout); },
    async exec(ns: string, ...args: Parameters<Executor["exec"]>) {
      expect(ns).toBe("test");
      return f.executor.exec(...args);
    },
    async openPodForward(namespace: string, pod: string, remotePort: number) {
      return f.startForward({ namespace, target: { kind: "pod", name: pod }, remotePort });
    },
  }) };
  try {
    const relay = await root.get(PodRelayTransport.provider(env, options));
    expect((await relay.connect({ host: "127.0.0.1", port: 8099 })).port).toBeGreaterThan(0);
  } finally { await root.dispose(); await f.relay.dispose(); }
  expect(f.stats()).toEqual({ discoveries: 1, probes: 1, launches: 1, forwards: 1, stops: 1 });
});

test("a candidate exec failure does not poison shared relay startup or expose its cause", async () => {
  const f = fixture();
  const spans: AccessResult[] = [];
  const run = f.executor.run, exec = f.executor.exec;
  f.executor.run = async args => {
    const { items } = JSON.parse((await run(args)).stdout);
    return ok(JSON.stringify({ items: [...items, { ...items[0], metadata: { name: "first" } }] }));
  };
  f.executor.exec = async (target, command, opts) => {
    if (target.pod === "first") throw new KubernetesError("private details", { kind: "connection_lost", code: 1006 });
    return exec(target, command, opts);
  };
  try {
    await withAccessTracer({
      startSpan: name => name === "pod-relay.probe" ? name : undefined,
      endSpan: (_, result) => { spans.push(result); },
    }, () => Promise.all(["a", "b"].map(host => f.relay.connect({ host, port: 1234 }))));
    expect(spans).toMatchObject([
      { status: "failed", errorCode: 1006, attributes: { kind: "connection_lost" } },
      { status: "ok", attributes: { eligible: true, exitCode: 0 } },
    ]);
    expect(JSON.stringify(spans)).not.toContain("private details");
    expect(f.stats().launches).toBe(1);
  } finally { await f.relay.dispose(); }
});

test("an exec status without exit code permits the other interpreter", async () => {
  const f = fixture();
  const exec = f.executor.exec;
  f.executor.exec = async (target, command, opts) => {
    if (command[0] === "python3") throw new KubernetesError("missing", { kind: "invalid_response" });
    return exec(target, ["python3", ...command.slice(1)], opts);
  };
  try {
    await f.relay.connect({ host: "example", port: 80 });
    expect(f.stats().launches).toBe(1);
  } finally { await f.relay.dispose(); }
});

test("probe failures preserve permission, budget and terminal error details", async () => {
  for (const error of [kubernetesHttpError(403), kubernetesHttpError(429), kubernetesHttpError(404),
    new Error("unexpected")]) {
    const f = fixture();
    let probes = 0;
    f.executor.exec = async () => { probes++; throw error; };
    try {
      await expect(f.relay.connect({ host: "example", port: 80 })).rejects.toBe(error);
      expect(probes).toBe(1);
    } finally { await f.relay.dispose(); }
  }
});

test("exec HTTP 500 on a probe permits another interpreter within the discovery budget", async () => {
  const f = fixture();
  const exec = f.executor.exec;
  const probes: string[] = [];
  f.executor.exec = async (target, command, opts) => {
    if (!command.includes(POD_RELAY_SCRIPT)) probes.push(command[0]!);
    if (command[0] === "python3") throw kubernetesHttpError(500);
    return exec(target, ["python3", ...command.slice(1)], opts);
  };
  try {
    await f.relay.connect({ host: "db", port: 3306 });
    expect(probes).toEqual(["python3", "python"]);
    expect(f.relay.state).toBe("ready");
    expect(f.stats().launches).toBe(1);
  } finally { await f.relay.dispose(); }
});

test("concurrent callers share one new discovery after a failed probe cools down", async () => {
  const f = fixture({ discoveryCooldownMs: 0 });
  const exec = f.executor.exec;
  const target = { host: "db", port: 3306 };
  f.executor.exec = async () => { throw kubernetesHttpError(500); };
  try {
    await expect(f.relay.connect(target)).rejects.toMatchObject({ code: 500 });
    expect(f.relay.state).toBe("unavailable");
    f.executor.exec = exec;
    await Promise.all([f.relay.connect(target), f.relay.connect(target)]);
    expect(f.stats().discoveries).toBe(2);
    expect(f.stats().launches).toBe(1);
    expect(f.relay.state).toBe("ready");
  } finally { await f.relay.dispose(); }
  expect(f.relay.state).toBe("disposed");
});

test("cancellation stops ordinary exec but keeps a relay session and its forward alive until release", async () => {
  const cancel = new AbortController();
  const root = new ClientManager(cancel.signal);
  const f = fixture();
  let session: AbortSignal | undefined;
  let tunnel: AbortSignal | undefined;
  const start = spyOn(forwards, "startPortForward").mockImplementation(args => {
    tunnel = args.signal;
    return f.startForward(args);
  });
  const executor: Executor = {
    run: f.executor.run,
    exec: async (target, command, opts) => {
      if (command[0] === "ordinary") {
        await once(opts!.signal!, "abort");
        return ok("cancelled");
      }
      if (command.includes(POD_RELAY_SCRIPT)) session = opts?.signal;
      return f.executor.exec(target, command, opts);
    },
  };
  const env = { clientKey: "cluster", createClient: (_: unknown, signal: AbortSignal) => {
    const access = new KubernetesAccess({ namespace: "test" }, signal, executor);
    spyOn(access, "list").mockImplementation(async () => JSON.parse((await executor.run(["get", "pods"])).stdout));
    return access;
  } };
  try {
    const access = await root.get(env);
    const relay = await root.get(PodRelayTransport.provider(env, options));
    await relay.connect({ host: "127.0.0.1", port: 8099 });
    const ordinary = access.exec("test", { pod: "helper" }, ["ordinary"]);
    await Promise.resolve();
    cancel.abort(new Error("caller stopped"));
    expect((await ordinary).stdout).toBe("cancelled");
    expect(session?.aborted).toBe(false);
    expect(tunnel?.aborted).toBe(false);
    await relay.dispose();
    expect(session?.aborted).toBe(true);
    expect(tunnel?.aborted).toBe(true);
    expect(f.stats().stops).toBe(1);
  } finally {
    start.mockRestore();
    await root.dispose();
    await f.relay.dispose();
  }
});
