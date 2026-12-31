#!/usr/bin/env node
// Starts the `bls` program made for this machine.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const targets = {
  "darwin-arm64": "bin/bls-darwin-arm64",
  "linux-arm64": "bin/bls-linux-arm64",
  "linux-x64": "bin/bls-linux-x64",
  "win32-x64": "bin/bls-win32-x64.exe",
};
const binary = targets[`${process.platform}-${process.arch}`];
if (!binary) {
  console.error(
    `bls: unsupported platform ${process.platform}-${process.arch} (supported: macOS arm64, Linux x64, Linux arm64, Windows x64)`
  );
  process.exit(1);
}
const program = fileURLToPath(new URL(binary, import.meta.url));
const child = spawn(program, process.argv.slice(2), { stdio: "inherit" });
const win32 = process.platform === "win32";
const signals = win32 ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
for (const signal of signals) process.on(signal, () => child.kill(win32 ? undefined : signal));
child.on("error", (e) => {
  console.error(`bls: cannot start ${program}: ${e.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => process.exit(code ?? (signal && constants.signals[signal] ? 128 + constants.signals[signal] : 1)));
