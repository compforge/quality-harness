import { expect, test } from "bun:test";
import type { Endpoint } from "@compforge/harness-common";
import { endpointFromUrl, validateEndpoint, mysqlEndpoint, NetworkEndpoint, redisEndpoint } from "../src/network/endpoint";

for (const [url, expected] of [
  ["http://store.demo/path", { scheme: "http", host: "store.demo", port: 80, secure: false }],
  ["HTTPS://Store.Example:443/path", { scheme: "https", host: "store.example", port: 443, secure: true }],
  ["https://127.0.0.1:9443", { scheme: "https", host: "127.0.0.1", port: 9443, secure: true }],
  ["https://[::1]:9443/object", { scheme: "https", host: "::1", port: 9443, secure: true }],
  ["wss://stream.example", { scheme: "wss", host: "stream.example", port: 443, secure: true }],
  ["ws://stream.example", { scheme: "ws", host: "stream.example", port: 80, secure: false }],
  ["ftp://files.example:21", { scheme: "ftp", host: "files.example", port: 21, secure: false }],
  ["tls://store.demo:9443", { scheme: "tls", host: "store.demo", port: 9443, secure: true }],
  ["mysql://db.demo:3306/database", { scheme: "mysql", host: "db.demo", port: 3306, secure: false }],
] as const) {
  test(`network projection of ${url}`, () => expect(endpointFromUrl(url)).toMatchObject(expected));
}

test("URL projection drops credentials and resource identity without mutating the URL", () => {
  const url = new URL("https://user:password@bucket.example/object?signature=secret#fragment");
  const before = url.href;
  expect(endpointFromUrl(url)).toMatchObject({ scheme: "https", host: "bucket.example", port: 443, secure: true });
  expect(url.href).toBe(before);
});

for (const url of ["/relative?token=secret", "file:///private/file", "mysql://db.demo/database", "custom://db.demo", "constructor://host", "https://user:secret@host:99999/path"]) {
  test(`invalid or unresolved network address is rejected: ${url.split(":")[0]}`, () => {
    expect(() => endpointFromUrl(url)).toThrow();
    try { endpointFromUrl(url); } catch (error) {
      expect(String(error)).not.toContain("secret");
      expect((error as Error).cause).toBeUndefined();
    }
  });
}

test("validates addresses without resolving hosts or interpreting Service ownership", () => {
  for (const endpoint of [
    { host: "service.other-namespace", port: 8080 },
    { host: "2001:db8::1", port: 443, scheme: "https", secure: true },
    { host: "db.demo", port: 3306, scheme: "mysql", secure: true },
  ]) expect(() => validateEndpoint(endpoint)).not.toThrow();
});

for (const patch of [
  { host: "" }, { host: "host/path" }, { host: "user:password@host" }, { host: "[::1]" },
  { host: "host:8080" }, { host: "bad host" }, { host: "host?token=secret" },
  { port: 0 }, { port: 65536 }, { port: 3.5 }, { port: NaN },
  { scheme: "HTTPS" }, { scheme: "https:" }, { scheme: "" },
  { name: 1 }, { description: {} },
  { secure: "yes" }, { scheme: "https" }, { scheme: "https", secure: false },
  { scheme: "http", secure: true }, { scheme: "tls" }, { scheme: "tls", secure: false },
]) {
  test(`invalid endpoint fields are rejected: ${JSON.stringify(patch)}`, () => {
    expect(() => validateEndpoint({ host: "host", port: 443, ...patch } as Endpoint)).toThrow();
  });
}

test("endpoint labels survive construction and leave logical identity unchanged", () => {
  const labels = { name: "archive", description: "Long-term storage" };
  const url = endpointFromUrl("https://user:secret@store.demo/objects?signature=secret", labels);
  const other = new NetworkEndpoint({ host: "store.demo", port: 443, scheme: "https", name: "backup" });
  expect(url).toMatchObject(labels);
  expect(other.name).toBe("backup");
  expect(url.id()).toBe(other.id());
  expect(url.id()).toBe(endpointFromUrl("https://store.demo").id());
  expect(JSON.stringify(url)).not.toContain("secret");
  expect(mysqlEndpoint("db.demo", 3306, false, labels)).toMatchObject(labels);
  expect(redisEndpoint("cache.demo", 6379, true, labels)).toMatchObject(labels);
});

test("logical identity normalizes addresses and distinguishes protocol and encryption", () => {
  const mysql = mysqlEndpoint("Db.Demo");
  expect(mysql.id()).toBe(endpointFromUrl("mysql://reader:secret@db.demo:3306/other").id());
  expect(mysql.id()).not.toContain("secret");
  expect(mysql.id()).not.toBe(mysqlEndpoint("db.demo", 3306, true).id());
  expect(mysql.id()).not.toBe(redisEndpoint("db.demo", 3306).id());
  expect(redisEndpoint("::1").id()).toBe(redisEndpoint("0:0:0:0:0:0:0:1").id());
  expect(Object.isFrozen(mysql)).toBe(true);
});
