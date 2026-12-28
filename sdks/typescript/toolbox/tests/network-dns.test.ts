import { expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { probeDns, type ConnectivityExecutor } from "../src/network/connectivity";
import { endpointFromUrl } from "../src/network/endpoint";
import { execute } from "./network-executor";

const target = endpointFromUrl("https://user:private@store.demo/object?token=secret", { name: "archive" });
const timeoutMs = 2000;
const host = "127.0.0.1";

function reply(packet: Buffer, flags = 0x8180, answer?: number[]) {
  const header = Buffer.from(packet);
  header.writeUInt16BE(flags, 2);
  if (!answer) return header;
  header.writeUInt16BE(1, 6);
  const kind = packet.readUInt16BE(packet.length - 4);
  return Buffer.concat([header, Buffer.from([192, 12, 0, kind, 0, 1, 0, 0, 0, 60, 0, answer.length, ...answer])]);
}

async function udpFixture(answer: (packet: Buffer) => Buffer | undefined, run: (port: number) => Promise<void>) {
  const server = createSocket("udp4");
  server.on("message", (packet, peer) => {
    const data = answer(packet);
    if (data) server.send(data, peer.port, peer.address);
  });
  await new Promise<void>(resolve => server.bind(0, host, resolve));
  try { await run(server.address().port); } finally { server.close(); }
}

test("UDP sends only a DNS question and retains the logical endpoint locally", async () => {
  await udpFixture(query => {
    expect([...query.subarray(12)]).toEqual([5, ...Buffer.from("store"), 4, ...Buffer.from("demo"), 0, 0, 1, 0, 1]);
    return reply(query, 0x8180, [192, 0, 2, 1]);
  }, async port => {
    const resolver = { host, port, password: "hidden" };
    const result = await probeDns(target, (command, options) => {
      expect(options.stdin).not.toMatch(/archive|private|secret|hidden/);
      return execute(command, options);
    }, { resolver, timeoutMs });
    expect(result).toMatchObject({ status: "passed", transport: "udp", recordType: "A", addresses: ["192.0.2.1"],
      resolver: { host, port }, attempts: [{ name: "store.demo" }], target: { name: "archive" } });
    expect(result.target.id()).toBe(target.id());
    expect(JSON.stringify(result)).not.toContain("hidden");
  });
});

test("TCP reads a fragmented length-prefixed AAAA answer", async () => {
  const server = createServer(socket => {
    let data = Buffer.alloc(0);
    socket.on("data", chunk => {
      data = Buffer.concat([data, chunk]);
      if (data.length < 2 || data.length < 2 + data.readUInt16BE()) return;
      const response = reply(data.subarray(2), 0x8180, [32, 1, 13, 184, ...Array(11).fill(0), 1]);
      socket.write(Buffer.from([0]));
      socket.end(Buffer.concat([Buffer.from([response.length]), response]));
    });
  });
  await new Promise<void>(resolve => server.listen(0, host, resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture port");
    const result = await probeDns(target, execute, { transport: "tcp", recordType: "AAAA",
      resolver: { host, port: address.port }, timeoutMs });
    expect(result).toMatchObject({ status: "passed", transport: "tcp", addresses: ["2001:db8::1"] });
  } finally { server.close(); }
});

for (const [flags, error] of [[0x8183, "NXDOMAIN"], [0x8185, "REFUSED"], [0x8182, "SERVFAIL"],
  [0x8380, "TRUNCATED"], [0x8180, "NODATA"]] as const) {
  test("DNS evidence preserves " + error, () => udpFixture(packet => reply(packet, flags), async port => {
    const result = await probeDns(target, execute, { resolver: { host, port }, timeoutMs });
    expect(result).toMatchObject({ status: "failed", error, addresses: [] });
  }));
}

test("mismatched transaction IDs cannot produce successful evidence", () => udpFixture(packet => {
  const answer = reply(packet, 0x8180, [192, 0, 2, 1]);
  answer[0] ^= 1;
  return answer;
}, async port => {
  expect((await probeDns(target, execute, { resolver: { host, port }, timeoutMs })).error).toBe("INVALID_RESPONSE");
}));

test("a DNS socket timeout is evidence", () => udpFixture(() => undefined, async port => {
  expect((await probeDns(target, execute, { resolver: { host, port }, timeoutMs: 300 })).error).toBe("TIMEOUT");
}));

// Substitute only the executor's resolver file and socket. Never read workstation DNS or query a real network.
function fixture(python: string): ConnectivityExecutor {
  return (command, options) => execute([...command.slice(0, -1), python + "\n" + command.at(-1)], options);
}

const config = `
import io, socket
open = lambda *args, **kwargs: io.BytesIO(b"nameserver 192.0.2.53\\nsearch svc.example\\noptions ndots:5\\n")
class Socket:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def settimeout(self, timeout): pass
    def connect(self, address): assert address == ("192.0.2.53", 53)
socket.socket = lambda *args: Socket()
`;

test("send EPERM retains the attempted search name and resolver", async () => {
  const result = await probeDns(target, fixture(config + `
def send(self, data): raise PermissionError(1, "sensitive message")
Socket.send = send`), { timeoutMs });
  expect(result).toMatchObject({ status: "failed", error: "EPERM", resolver: { host: "192.0.2.53", port: 53 },
    attempts: [{ name: "store.demo.svc.example", error: "EPERM" }] });
  expect(result.resolvConf).toBe("nameserver 192.0.2.53\nsearch svc.example\noptions ndots:5\n");
  expect(result.resolvConfTruncated).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("sensitive");
});

test("search falls back to the bare host after NXDOMAIN and respects an absolute name", async () => {
  const run = fixture(config + `
def send(self, packet): self.packet = packet
Socket.send = send
Socket.recv = lambda self, size: self.packet[:2] + bytes([129, 131]) + self.packet[4:]`);
  const result = await probeDns(target, run, { timeoutMs });
  expect(result.attempts.map(a => a.name)).toEqual(["store.demo.svc.example", "store.demo"]);
  const absolute = await probeDns({ host: "store.demo.", port: 443 }, run, { timeoutMs });
  expect(absolute.attempts).toEqual([{ name: "store.demo", error: "NXDOMAIN" }]);
});

test("system lookup uses the executor's resolver without attributing a server", async () => {
  const result = await probeDns({ host: "localhost", port: 443 }, execute, { transport: "system", timeoutMs });
  expect(result.status).toBe("passed");
  expect(result.addresses).toContain(host);
  expect(result.resolver).toBeUndefined();
});

test("input validation and cancellation prevent execution", async () => {
  const never = async () => { throw new Error("unexpected execution"); };
  for (const name of ["127.0.0.1", "::1", "a..b", "a".repeat(64)]) {
    await expect(probeDns({ host: name, port: 80 }, never, { timeoutMs })).rejects.toThrow("hostname");
  }
  await expect(probeDns(target, never, { resolver: { host: "dns.demo", port: 53 }, timeoutMs })).rejects.toThrow("resolver");
  await expect(probeDns(target, never, { timeoutMs: 0 })).rejects.toThrow("positive");
  await expect(probeDns(target, never, { timeoutMs, signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
});

test("tool errors, missing configuration and malformed executor results are acquisition failures", async () => {
  await expect(probeDns(target, async () => { throw new Error("missing python"); }, { timeoutMs })).rejects.toThrow("missing python");
  await expect(probeDns(target, fixture('import io\nopen = lambda *a, **k: io.BytesIO(b"")'), { timeoutMs })).rejects.toThrow("probe exit");
  await expect(probeDns(target, async () => "{}", { timeoutMs })).rejects.toThrow("Invalid DNS probe result");
});

test("compressed CNAME answers use only addresses on the alias chain", () => udpFixture(packet => {
  const header = reply(packet);
  header.writeUInt16BE(3, 6);
  return Buffer.concat([header, Buffer.from([
    192, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 7, 4, ...Buffer.from("edge"), 192, 18,
    192, packet.length + 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 8,
    192, 18, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 9,
  ])]);
}, async port => {
  const result = await probeDns(target, execute, { resolver: { host, port }, timeoutMs });
  expect(result.addresses).toEqual(["192.0.2.8"]);
}));

test("unrelated query names and inconsistent responses cannot be attributed to the endpoint", async () => {
  const resolver = { host, port: 53 };
  const options = { resolver, timeoutMs };
  const data = { resolver, elapsedMs: 1, attempts: [{ name: target.host }], addresses: ["192.0.2.1"] };
  for (const patch of [
    { resolvConf: 42 }, { resolvConf: "x".repeat(8193) }, { resolvConfTruncated: true },
    { resolver: { host, port: 5053 } }, { attempts: [{ name: "other.demo" }] },
    { attempts: [{ name: target.host, error: "REFUSED" }] }, { addresses: [] }, { addresses: ["::1"] },
  ]) {
    await expect(probeDns(target, async () => JSON.stringify({ ...data, ...patch }), options)).rejects.toThrow();
  }
  const cancel = new AbortController();
  await expect(probeDns(target, async () => {
    cancel.abort(new Error("cancelled during execution"));
    return JSON.stringify(data);
  }, { ...options, signal: cancel.signal })).rejects.toThrow("cancelled during execution");
});

test("system and explicit probes capture configuration without using it to select a server", async () => {
  const text = "# generated\nnameserver 192.0.2.54\nsearch example.test\n";
  const run = fixture('import io\nopen = lambda *a, **k: io.BytesIO(' + JSON.stringify(text) + '.encode())');
  const system = await probeDns({ host: "localhost", port: 80 }, run, { transport: "system", timeoutMs });
  expect(system.resolvConf).toBe(text);
  expect(system.resolver).toBeUndefined();
  await udpFixture(packet => reply(packet, 0x8185), async port => {
    const resolver = { host, port };
    const response = await probeDns(target, run, { resolver, timeoutMs });
    expect(response).toMatchObject({ resolver, resolvConf: text, error: "REFUSED" });
  });
});

test("a missing file does not block an explicit probe or a system lookup", async () => {
  const run = fixture("def open(*a, **k): raise FileNotFoundError()");
  const system = await probeDns({ host: "localhost", port: 80 }, run, { transport: "system", timeoutMs });
  expect(system.status).toBe("passed");
  expect(system).not.toHaveProperty("resolvConf");
  await udpFixture(packet => reply(packet, 0x8180, [192, 0, 2, 8]), async port => {
    const response = await probeDns(target, run, { resolver: { host, port }, timeoutMs });
    expect(response.status).toBe("passed");
    expect(response).not.toHaveProperty("resolvConf");
  });
  await expect(probeDns(target, run, { timeoutMs })).rejects.toThrow("probe exit");
});

test("truncating file evidence does not hide a later nameserver from the probe", async () => {
  const run = fixture(config + `
open = lambda *a, **k: io.BytesIO(b"#" * 9000 + b"\\nnameserver 192.0.2.53\\n")
def send(self, data): raise PermissionError(1, "denied")
Socket.send = send`);
  const response = await probeDns(target, run, { timeoutMs });
  expect(response.resolvConf).toBe("#".repeat(8192));
  expect(response).toMatchObject({ resolvConfTruncated: true, resolver: { host: "192.0.2.53", port: 53 }, error: "EPERM" });
});
