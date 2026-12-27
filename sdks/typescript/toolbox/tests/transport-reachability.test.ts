import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { setImmediate } from "node:timers/promises";
import type { Connection } from "mysql2/promise";
import { ClientManager, withAccessTracer, type AccessResult } from "@compforge/harness-common";
import { MysqlDatabase } from "../src/db/mysql";
import { DirectTransport, PortForwardTransport, type TcpPath } from "../src/transport";
import { redisEndpoint } from "../src/network/endpoint";

const target = { host: "private.example", port: 3306, user: "alice", password: "hidden", database: "orders" };
const options = { connectTimeoutMs: 500, queryTimeoutMs: 500 };
const refused = () => Object.assign(new Error("private native error"), { syscall: "connect", code: "ECONNREFUSED" });
function session() {
  return { destroy() {}, connection: { stream: { destroy() {} } } } as unknown as Connection;
}

test("the same direct route with different cooldowns needs separate managed instances", async () => {
  const root = new ClientManager();
  try {
    const short = DirectTransport.provider("test", 1000);
    const long = DirectTransport.provider("test", 30000);
    const a = await root.get(short), b = await root.get(long);
    expect(a.id()).toBe(b.id());
    expect(short.clientKey).not.toBe(long.clientKey);
    expect(a).not.toBe(b);
  } finally { await root.dispose(); }
});

test("one root shares direct TCP failure across clients but keeps logins, ports and roots separate", async () => {
  const root = new ClientManager(), next = new ClientManager();
  const direct = await root.get(DirectTransport.provider("test"));
  const same = await root.get(DirectTransport.provider("test"));
  const other = await next.get(DirectTransport.provider("test"));
  const users: string[] = [];
  const fallback: TcpPath = { kind: "tcp", name: "relay", connect: async () => ({ host: "localhost", port: 9000 }) };
  const calls: number[] = [];
  const dbs = [direct, same].map(path => new MysqlDatabase([path, fallback], options, async opts => {
    calls.push(opts.port!);
    if (opts.port === target.port) throw refused();
    users.push(opts.user!);
    return session();
  }));
  const results: AccessResult[] = [];
  try {
    expect(direct).toBe(same);
    expect(direct.id()).toBe(other.id());
    expect(direct.state).toBe("ready");
    await withAccessTracer({ startSpan: name => name, endSpan: (_, result) => { results.push(result); } }, async () => {
      await dbs[0]!.initialize(target);
      await dbs[1]!.initialize({ ...target, user: "bob", database: "inventory" });
    });
    expect(calls).toEqual([3306, 9000, 9000]);
    expect(users).toEqual(["alice", "bob"]);
    expect(direct.reachability(redisEndpoint("PRIVATE.EXAMPLE", 3306))).toBe("unreachable");
    expect(direct.reachability({ host: target.host, port: 3307 })).toBe("unknown");
    expect(other.reachability(target)).toBe("unknown");
    expect(results.some(r => r.attributes.skipped && r.attributes.phase === "cooldown")).toBe(true);
    expect(JSON.stringify(results)).not.toContain("private");
  } finally {
    await Promise.all(dbs.map(db => db.close()));
    await root.dispose();
    await next.dispose();
  }
  expect(direct.state).toBe("disposed");
});

test("only a confirmed socket timeout enters cooldown, never an opaque deadline or auth failure", async () => {
  const path = new DirectTransport();
  let calls = 0;
  const db = new MysqlDatabase(path, { ...options, connectTimeoutMs: 40 }, async (_, signal, feedback) => {
    calls++;
    if (calls === 1) throw Object.assign(new Error("authentication failed"), { code: "ER_ACCESS_DENIED_ERROR" });
    if (calls === 2) throw Object.assign(new Error("handshake timeout"), { code: "ETIMEDOUT" });
    return new Promise<Connection>((_, reject) => signal!.addEventListener("abort", () => {
      feedback!.timedOut();
      reject(signal!.reason);
    }, { once: true }));
  });
  try {
    await expect(db.initialize(target)).rejects.toThrow("authentication failed");
    await expect(db.initialize(target)).rejects.toThrow("handshake timeout");
    expect(path.reachability(target)).toBe("unknown");
    await expect(db.initialize(target)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await expect(db.initialize(target)).rejects.toThrow("cooling down");
    expect(calls).toBe(3);
  } finally { await db.close(); await path.dispose(); }
});

test("a real MySQL greeting timeout keeps the connected TCP address reachable", async () => {
  const server = createServer(socket => socket.resume());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const path = new DirectTransport();
  const addr = { ...target, host: "127.0.0.1", port: (server.address() as AddressInfo).port };
  const db = new MysqlDatabase(path, { ...options, connectTimeoutMs: 150 });
  try {
    await expect(db.initialize(addr)).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(path.reachability(addr)).toBe("reachable");
  } finally { await db.close(); await path.dispose(); server.close(); }
});

test("one recovery attempt runs after cooldown and a cancelled waiter does not cancel the owner", async () => {
  const path = new DirectTransport("test", undefined, 0);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let dials = 0;
  const controller = new AbortController();
  const dbs = [undefined, controller.signal, undefined].map(signal =>
    new MysqlDatabase(path, { ...options, signal }, async () => {
      if (++dials === 1) throw refused();
      await gate;
      return session();
    }));
  try {
    await expect(dbs[0]!.initialize(target)).rejects.toThrow();
    const owner = dbs[0]!.initialize(target);
    await setImmediate();
    const waiter = dbs[1]!.initialize(target);
    const second = dbs[2]!.initialize(target);
    await setImmediate();
    expect(path.reachability(target)).toBe("connecting");
    expect(dials).toBe(2);
    controller.abort(new Error("stop waiting"));
    await expect(waiter).rejects.toThrow("stop waiting");
    release();
    await Promise.all([owner, second]);
    expect(dials).toBe(3);
    expect(path.reachability(target)).toBe("reachable");
  } finally {
    release();
    await Promise.all(dbs.map(db => db.close()));
    await path.dispose();
  }
});

test("a forwarded listener failure never marks the original address offline", async () => {
  let forwarded = true;
  const path = new PortForwardTransport(async addr => forwarded ? { host: "localhost", port: 1234 } : addr);
  const db = new MysqlDatabase(path, options, async () => { throw refused(); });
  try {
    await expect(db.initialize(target)).rejects.toThrow();
    expect(path.reachability(target)).toBe("unknown");
    forwarded = false;
    await expect(db.initialize(target)).rejects.toThrow();
    expect(path.reachability(target)).toBe("unreachable");
  } finally { await db.close(); await path.dispose(); }
});
