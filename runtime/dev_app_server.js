// Supervises the compiled BloodScript app server (`server/main.js`) inside `bls dev`.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect, createServer as createNetServer } from "node:net";
import { join } from "node:path";

const DOTENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseDotenv(text) {
  const out = {};
  if (typeof text !== "string") return out;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ") || line.startsWith("export\t")) {
      line = line.slice(7).trim();
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!DOTENV_KEY_RE.test(key)) continue;
    let rawVal = line.slice(eq + 1).trim();
    let val = "";
    if (rawVal.startsWith("\"")) {
      let i = 1;
      let escaped = false;
      let end = rawVal.length;
      while (i < rawVal.length) {
        const ch = rawVal[i];
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") { end = i; break; }
        i++;
      }
      val = rawVal.slice(1, end).replace(/\\([nrt"\\])/g, (_, c) => (
        c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c
      ));
    } else if (rawVal.startsWith("'")) {
      const end = rawVal.indexOf("'", 1);
      val = end >= 0 ? rawVal.slice(1, end) : rawVal.slice(1);
    } else {
      const hashIdx = rawVal.search(/[ \t]#/);
      val = (hashIdx >= 0 ? rawVal.slice(0, hashIdx) : rawVal).trim();
    }
    if (val.includes("\0")) continue;
    out[key] = val;
  }
  return out;
}

function effectiveHostEnv(rawEnv = process.env) {
  const src = rawEnv || {};
  const rawKeys = src.BLS_HOST_ENV_KEYS;
  if (typeof rawKeys === "string" && rawKeys.startsWith("[")) {
    try {
      const parsed = JSON.parse(rawKeys);
      if (Array.isArray(parsed)) {
        const allow = new Set(parsed.filter((k) => typeof k === "string" && k !== "BLS_HOST_ENV_KEYS"));
        const filtered = {};
        for (const k of allow) {
          if (src[k] !== undefined) filtered[k] = src[k];
        }
        return filtered;
      }
    } catch {}
  }
  const copy = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "BLS_HOST_ENV_KEYS" || v === undefined) continue;
    copy[k] = v;
  }
  return copy;
}

// Merge `.env` then `.env.local` underneath `baseEnv` (existing process env always wins).
export function loadDotenvEnv(cwd, baseEnv = process.env) {
  const dotenv = {};
  for (const name of [".env", ".env.local"]) {
    try {
      const raw = readFileSync(join(cwd, name), "utf8");
      Object.assign(dotenv, parseDotenv(raw));
    } catch {}
  }
  const merged = { ...dotenv };
  for (const [k, v] of Object.entries(effectiveHostEnv(baseEnv))) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

function findFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function tryConnect(host, port, timeoutMs = 150) {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

export function createAppServerManager(options = {}) {
  const cwd = options.cwd || process.cwd();
  const runtimeCmd = options.runtimeCmd || process.execPath;
  const host = "127.0.0.1";
  const readyTimeoutMs = options.readyTimeoutMs ?? 10000;
  const stopGraceMs = options.stopGraceMs ?? 1500;
  const stdoutStream = options.stdout || process.stdout;
  const stderrStream = options.stderr || process.stderr;
  const onCrash = options.onCrash || (() => {});

  // State: "idle" | "starting" | "ready" | "crashed" | "stopped"
  let state = "idle";
  let proc = null;
  let port = null;
  let lastCrash = null; // { code, message, frame }
  let closing = false;

  // Single-flight restart loop with one pending slot so bursts coalesce to one more restart.
  let running = false;
  let pendingScript = null;
  let loopPromise = null;
  let restartSeq = 0;

  // In-flight proxied requests holding the current child's target port, drained before stopping on restart.
  let activeRequests = 0;
  let drainWaiters = [];

  function flushDrainWaiters() {
    if (drainWaiters.length === 0) return;
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const fn of waiters) fn();
  }

  function waitForDrain(timeoutMs = stopGraceMs) {
    if (activeRequests === 0 || closing) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      drainWaiters.push(finish);
    });
  }

  function releaseRequest() {
    if (activeRequests > 0) activeRequests--;
    if (activeRequests === 0) flushDrainWaiters();
  }

  async function stopChild(p) {
    if (!p || p.exitCode !== null || p.signalCode !== null) return;
    await new Promise((done) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(t1);
        clearTimeout(t2);
        done();
      };
      p.once("exit", finish);
      p.once("error", finish);
      // Closing stdin asks the server to stop, on Windows too. It answers the requests it has; a signal ends it at once.
      try { p.stdin?.end(); } catch {}
      const t1 = setTimeout(() => {
        try { p.kill(process.platform === "win32" ? undefined : "SIGTERM"); } catch {}
      }, 300);
      const t2 = setTimeout(() => {
        try { p.kill("SIGKILL"); } catch {}
        finish();
      }, stopGraceMs);
      t1.unref?.();
      t2.unref?.();
    });
  }

  async function stopCurrent({ drain = false } = {}) {
    const p = proc;
    if (drain && p && activeRequests > 0 && !closing) {
      await waitForDrain(stopGraceMs);
    }
    proc = null;
    port = null;
    await stopChild(p);
  }

  async function startOnce(scriptPath, mySeq, attempt = 0) {
    const chosenPort = await findFreePort(host);
    if (closing || mySeq !== restartSeq) return { status: "cancelled" };

    const t0 = performance.now();
    const isBunRuntime = /(?:^|[\\/])bun(?:\.exe)?$/i.test(String(runtimeCmd || ""));
    const spawnArgs = isBunRuntime ? ["--no-env-file", scriptPath] : [scriptPath];
    const child = spawn(runtimeCmd, spawnArgs, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...loadDotenvEnv(cwd, process.env),
        PORT: String(chosenPort),
        HOST: host,
        BLS_DEV: "1",
        BLS_WATCH_STDIN: "1",
      },
    });
    child.stdin?.on("error", () => {});
    proc = child;
    port = chosenPort;

    let bound = false;
    let exited = false;
    let exitInfo = null;
    let sawAddrInUse = false;
    const recentErr = [];

    // Stream output live to the terminal while keeping recent stderr lines for crash overlays.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      try { stdoutStream.write(chunk); } catch {}
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (!bound && /EADDRINUSE/i.test(chunk)) sawAddrInUse = true;
      for (const line of chunk.split("\n")) {
        if (line) {
          recentErr.push(line);
          if (recentErr.length > 30) recentErr.shift();
        }
      }
      try { stderrStream.write(chunk); } catch {}
    });

    child.on("error", (err) => {
      exited = true;
      exitInfo = { code: null, signal: null, error: err };
    });
    child.on("exit", (code, signal) => {
      exited = true;
      exitInfo = { code, signal, error: null };
      if (proc === child && bound && !closing) {
        proc = null;
        port = null;
        state = "crashed";
        lastCrash = {
          code: "E_SERVER_CRASH",
          message: `app server exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`,
          frame: recentErr.join("\n"),
        };
        onCrash(lastCrash);
      }
    });

    const deadline = Date.now() + readyTimeoutMs;
    while (!exited && !closing && mySeq === restartSeq && Date.now() < deadline) {
      if (await tryConnect(host, chosenPort, 100)) {
        if (!exited && !closing && mySeq === restartSeq) {
          bound = true;
        }
        break;
      }
      if (!exited && !closing && mySeq === restartSeq) {
        await new Promise((r) => setTimeout(r, 15));
      }
    }

    if (closing || mySeq !== restartSeq) {
      if (proc === child) {
        await stopCurrent();
      } else {
        await stopChild(child);
      }
      return { status: "cancelled" };
    }

    if (bound) {
      const startMs = Math.round(performance.now() - t0);
      state = "ready";
      lastCrash = null;
      return { status: "ready", port: chosenPort, startMs };
    }

    // Retry once on rare port race between findFreePort and child listen.
    if (attempt === 0 && sawAddrInUse) {
      await stopCurrent();
      return startOnce(scriptPath, mySeq, 1);
    }

    const timedOut = !exited;
    if (timedOut) {
      await stopCurrent();
    } else if (proc === child) {
      proc = null;
      port = null;
    }

    state = "crashed";
    lastCrash = {
      code: timedOut ? "E_SERVER_TIMEOUT" : "E_SERVER_CRASH",
      message: timedOut
        ? `app server did not listen on PORT=${chosenPort} within ${readyTimeoutMs}ms`
        : `app server failed to start (${exitInfo?.error ? exitInfo.error.message : exitInfo?.signal ? `signal ${exitInfo.signal}` : `code ${exitInfo?.code}`})`,
      frame: recentErr.join("\n"),
    };
    return { status: "crashed", error: lastCrash };
  }

  async function runRestartLoop() {
    running = true;
    let lastResult = { status: "stopped" };
    try {
      while (!closing && pendingScript !== null) {
        const script = pendingScript;
        pendingScript = null;
        const mySeq = restartSeq;
        state = "starting";
        await stopCurrent({ drain: true });
        if (closing) return { status: "stopped" };
        if (pendingScript !== null) continue;
        lastResult = await startOnce(script, mySeq, 0);
      }
      return lastResult;
    } finally {
      running = false;
      if (!closing && pendingScript !== null) {
        loopPromise = runRestartLoop();
      }
    }
  }

  function restart(scriptPath) {
    if (closing) return Promise.resolve({ status: "stopped" });
    restartSeq++;
    pendingScript = scriptPath;
    state = "starting";
    if (!running) {
      loopPromise = runRestartLoop();
    }
    return loopPromise;
  }

  async function stop() {
    pendingScript = null;
    restartSeq++;
    if (running && loopPromise) {
      await loopPromise;
    }
    await stopCurrent();
    if (!closing) {
      state = "idle";
      lastCrash = null;
    }
  }

  async function waitForTarget({ track = false } = {}) {
    while (running && loopPromise && !closing) {
      await loopPromise;
    }
    if (closing || state === "stopped") {
      return { ok: false, reason: "stopped" };
    }
    if (state === "ready" && port) {
      if (track) {
        activeRequests++;
        let released = false;
        const release = () => {
          if (!released) {
            released = true;
            releaseRequest();
          }
        };
        return { ok: true, target: { hostname: host, port }, release };
      }
      return { ok: true, target: { hostname: host, port } };
    }
    if (state === "idle") {
      return { ok: false, reason: "idle" };
    }
    return { ok: false, reason: "crashed", error: lastCrash };
  }

  async function close() {
    closing = true;
    pendingScript = null;
    restartSeq++;
    state = "stopped";
    flushDrainWaiters();
    if (running && loopPromise) {
      await loopPromise;
    }
    await stopCurrent();
  }

  return {
    restart,
    stop,
    waitForTarget,
    close,
    get state() { return state; },
    get port() { return port; },
    get pid() { return proc?.pid ?? null; },
    get lastCrash() { return lastCrash; },
  };
}
