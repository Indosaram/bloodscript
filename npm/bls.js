#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { platform, arch } = process;
const isWin = platform === "win32";
const ext = isWin ? ".exe" : "";
const pkgName = `@bloodscript/${platform}-${arch}`;
const binRelPath = `bin/bls${ext}`;

function resolveBinary() {
  try {
    return require.resolve(`${pkgName}/${binRelPath}`);
  } catch {
    // Optional dependency not installed; fall back to local bundled binary.
  }

  try {
    return require.resolve(pkgName);
  } catch {
    // Fall back to direct path beside launcher.
  }

  const fallback = fileURLToPath(
    new URL(`bin/bls-${platform}-${arch}${ext}`, import.meta.url)
  );
  if (existsSync(fallback)) {
    return fallback;
  }

  return fallback;
}

const program = resolveBinary();
const child = spawn(program, process.argv.slice(2), { stdio: "inherit" });

const signals = isWin
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP"];

for (const signal of signals) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on("error", (e) => {
  console.error(`bls: cannot start ${program}: ${e.message}`);
  process.exitCode = 1;
});

child.on("exit", (code, signal) => {
  if (code !== null) {
    process.exit(code);
  }
  const sigNum = signal ? constants.signals[signal] ?? 0 : 0;
  process.exit(128 + sigNum);
});
