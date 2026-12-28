import { spawn } from "node:child_process";
import type { ConnectivityExecutor } from "../src/network/connectivity";

export const execute: ConnectivityExecutor = (command, options) => new Promise((resolve, reject) => {
  const process = spawn(command[0]!, command.slice(1), { signal: options.signal, timeout: options.timeoutMs + 500 });
  let output = "";
  process.stdout.on("data", chunk => { output += chunk; });
  process.on("error", reject);
  process.on("close", code => code === 0 ? resolve(output) : reject(new Error(`probe exit ${code}`)));
  process.stdin.end(options.stdin);
});
