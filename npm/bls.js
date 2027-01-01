#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";

const target = `${process.platform}-${process.arch}`;
if (!["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"].includes(target)) {
  console.error(`bls: unsupported platform ${target} (supported: macOS arm64, macOS x64, Linux x64, Linux arm64, Windows x64)`);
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
if (win32) {
  // Console Ctrl+C is already delivered to the child process group; let child exit propagate its code.
  process.on("SIGINT", () => {});
  for (const signal of ["SIGTERM", "SIGHUP", "SIGBREAK"]) process.on(signal, () => child.kill());
} else {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
}
child.on("error", (e) => {
  console.error(`bls: cannot start ${program}: ${e.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => process.exit(code ?? (signal && constants.signals[signal] ? 128 + constants.signals[signal] : 1)));
