#!/usr/bin/env node
// Starts the `bls` program made for this machine.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const program = fileURLToPath(new URL(`bin/bls-${process.platform}-${process.arch}`, import.meta.url));
const child = spawn(program, process.argv.slice(2), { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (e) => {
  console.error(`bls: cannot start ${program}: ${e.message}`);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => process.exit(code ?? 128 + constants.signals[signal]));
