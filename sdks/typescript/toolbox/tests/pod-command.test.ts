import { expect, test } from "bun:test";
import { PodCommandTransport, PodPythonTransport, type PodRunner } from "../src/transport";
import { TimeoutError } from "../src/errors";

test("argv stays separate from JSON stdin and Python uses the same runner", async () => {
  const commands: string[][] = [];
  const exec: PodRunner = async (argv, { stdin, signal, timeoutMs }) => {
    commands.push([...argv]);
    expect(timeoutMs).toBe(800);
    expect(signal.aborted).toBeFalse();
    expect(JSON.parse(stdin)).toEqual({ value: "a'\n$HOME" });
    return "one\ntwo\n";
  };
  const input = { value: "a'\n$HOME" };
  const pod = new PodCommandTransport(exec);
  const python = new PodPythonTransport(exec, "python3");
  expect(await pod.run(["/bin/catalog", "read item"], input, 800)).toBe("one\ntwo\n");
  await python.run("pass", input, 800);
  expect(commands).toEqual([["/bin/catalog", "read item"], ["python3", "-c", "pass"]]);
  await pod.dispose();
  await python.dispose();
});

test("invalid requests fail before exec and runner failure never triggers replay", async () => {
  let count = 0;
  const pod = new PodCommandTransport(async () => { count++; throw new Error("lost"); });
  for (const argv of [[], [" "], ["a", "bad\0arg"], [123] as unknown as string[]]) {
    await expect(pod.run(argv, {}, 50)).rejects.toMatchObject({ kind: "invalid_argument" });
  }
  await expect(pod.run(["a"], undefined, 50)).rejects.toMatchObject({ kind: "invalid_argument" });
  await expect(pod.run(["a"], {}, 0)).rejects.toMatchObject({ kind: "invalid_argument" });
  await expect(pod.run(["a"], {}, 50)).rejects.toThrow("lost");
  expect(count).toBe(1);
  await pod.dispose();
});

test("deadlines and individual cancellation stop only their own request; disposal stops the rest", async () => {
  const signals: AbortSignal[] = [];
  const pod = new PodCommandTransport((_, { signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  const caller = new AbortController();
  const request = pod.run(["read"], null, 1000, caller.signal);
  const pending = pod.run(["read"], null, 1000);
  caller.abort(new Error("stop"));
  await expect(request).rejects.toThrow("stop");
  await expect(pod.run(["read"], null, 5)).rejects.toBeInstanceOf(TimeoutError);
  expect(signals.map(s => s.aborted)).toEqual([true, false, true]);
  const stopped = pending.catch(error => error);
  await pod.dispose();
  expect((await stopped).message).toBe("Transport disposed");
  await expect(pod.run(["read"], null, 100)).rejects.toThrow("Transport disposed");
  expect(signals).toHaveLength(3);
  expect(signals[1]!.aborted).toBeTrue();
});
