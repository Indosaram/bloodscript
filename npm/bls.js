#!/usr/bin/env node
// Starts the `bls` program made for this machine.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";

const target = `${process.platform}-${process.arch}`;
if (!["darwin-arm64", "linux-arm64", "linux-x64", "win32-x64"].includes(target)) {
  console.error(`bls: unsupported platform ${target} (supported: macOS arm64, Linux x64, Linux arm64, Windows x64)`);
  process.exit(1);
}
// npm installs only the package with this machine's program.
let program;
try {
  program = createRequire(import.meta.url).resolve(`@bloodscript/${target}/bin/bls${process.platform === "win32" ? ".exe" : ""}`);
} catch {
  console.error(`bls: the package @bloodscript/${target} is missing; install bloodscript again on this machine, with optional dependencies`);
  process.exit(1);
}
const child = spawn(program, process.argv.slice(2), { stdio: "inherit" });
const win32 = process.platform === "win32";
const signals = win32 ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"];
for (const signal of signals) process.on(signal, () => child.kill(win32 ? undefined : signal));
child.on("error", (e) => {
  console.error(`bls: cannot start ${program}: ${e.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => process.exit(code ?? (signal && constants.signals[signal] ? 128 + constants.signals[signal] : 1)));
