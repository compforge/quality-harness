import { expect, test } from "bun:test";
import { runArgv } from "../src/kubernetes/executor";

test("Node runs a packaged Pod command with JSON stdin and verbatim stdout", async () => {
  const transport = new URL("../dist/transport/index.js", import.meta.url).href;
  const executor = new URL("../dist/kubernetes/executor.js", import.meta.url).href;
  const result = await runArgv(["node", "--input-type=module", "-e", `
    import { PodCommandTransport } from ${JSON.stringify(transport)};
    import { runArgv } from ${JSON.stringify(executor)};
    const pod = new PodCommandTransport(async (argv, options) => {
      const result = await runArgv(argv, options);
      if (!result.ok) throw new Error("child failed");
      return result.stdout;
    });
    try {
      const script = 'process.stdin.pipe(process.stdout)';
      process.stdout.write(await pod.run([process.execPath, "-e", script], { key: "sample" }, 3000));
    } finally { await pod.dispose(); }
  `], { timeoutMs: 5000 });
  expect(result.ok).toBeTrue();
  expect(result.stdout).toBe('{"key":"sample"}');
});
