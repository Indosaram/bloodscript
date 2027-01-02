// The browser that the page tests use: Chromium, or the one that BLS_BROWSER names.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function loadPlaywright() {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const candidates = [
    process.env.BLS_PLAYWRIGHT,
    process.cwd(),
    repoRoot,
    join(repoRoot, "bench"),
    join(homedir(), "tools", "pw"),
  ].filter(Boolean);

  const tried = new Set();
  let lastErr = null;
  for (const dir of candidates) {
    const base = dir.endsWith("/") || dir.endsWith("\\") ? dir : `${dir}/`;
    if (tried.has(base)) continue;
    tried.add(base);
    try {
      return createRequire(base)("playwright-core");
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("playwright-core not found; set BLS_PLAYWRIGHT or run scripts/ci.sh");
}

function findSystemChromium() {
  const paths = process.platform === "darwin"
    ? [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      ]
    : process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ];
  for (const p of paths) {
    if (existsSync(p)) return p;
  }
  return null;
}

const engines = loadPlaywright();

export const launch = async (opts = {}) => {
  const name = process.env.BLS_BROWSER ?? "chromium";
  const engine = engines[name];
  if (!engine) throw new Error(`Unknown BLS_BROWSER: ${name}`);

  const launchOpts = { ...opts };
  if (process.env.BLS_BROWSER_PATH && !launchOpts.executablePath) {
    launchOpts.executablePath = process.env.BLS_BROWSER_PATH;
  } else if (name === "chromium" && process.env.BLS_BROWSER_CHANNEL && !launchOpts.channel && !launchOpts.executablePath) {
    launchOpts.channel = process.env.BLS_BROWSER_CHANNEL;
  }

  try {
    return await engine.launch(launchOpts);
  } catch (err) {
    if (
      name === "chromium" &&
      !launchOpts.executablePath &&
      !launchOpts.channel &&
      /Executable doesn't exist|Failed to launch/i.test(String(err?.message ?? err))
    ) {
      const sysChrome = findSystemChromium();
      if (sysChrome) {
        return await engine.launch({ ...launchOpts, executablePath: sysChrome });
      }
    }
    throw err;
  }
};
