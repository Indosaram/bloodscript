import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppServerManager, loadDotenvEnv, parseDotenv } from "./dev_app_server.js";
import { proxyHttp } from "./proxy.js";

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function makeServerScript({ delayMs = 0, pidLogPath = null, submitLogPath = null, version = "v1", preListenLog = null } = {}) {
  return `
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
const port = Number(process.env.PORT);
const host = process.env.HOST || "127.0.0.1";
${pidLogPath ? `appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");` : ""}
${preListenLog ? `process.stdout.write(${JSON.stringify(preListenLog)});` : ""}
const srv = createServer(async (req, res) => {
  if (req.url === "/crash") {
    process.stderr.write("fatal boom in handler\\n");
    process.exit(1);
  }
  if (req.method === "POST" && req.url === "/submit") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    ${submitLogPath ? `appendFileSync(${JSON.stringify(submitLogPath)}, body + "\\n");` : ""}
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)}, body }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid }));
});
const stop = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 100).unref(); };
process.on("SIGTERM", stop);
if (process.env.BLS_WATCH_STDIN === "1") {
  process.stdin.resume();
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}
setTimeout(() => srv.listen(port, host), ${delayMs});
`;
}

test("streams server stdout live before port binds and stops cleanly with no orphan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-app-live-"));
  const script = join(dir, "main.mjs");
  await writeFile(script, makeServerScript({ delayMs: 80, preListenLog: "booting-live\n" }));

  let sawBeforeReady = false;
  let ready = false;
  let output = "";
  const mgr = createAppServerManager({
    cwd: dir,
    stdout: {
      write(chunk) {
        output += chunk;
        if (!ready && output.includes("booting-live")) sawBeforeReady = true;
      },
    },
    stderr: { write() {} },
  });

  try {
    const st = await mgr.restart(script);
    ready = true;
    assert.equal(st.status, "ready");
    assert.equal(sawBeforeReady, true, "expected stdout to stream live before listen completes");
    const pid = mgr.pid;
    assert.ok(isAlive(pid));
    await mgr.close();
    assert.equal(isAlive(pid), false, "child process should not remain alive after close()");
  } finally {
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a save while a restart is running leads to exactly one more restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-app-coalesce-"));
  const script = join(dir, "main.mjs");
  const pidLog = join(dir, "pids.txt");
  await writeFile(script, makeServerScript({ delayMs: 120, pidLogPath: pidLog, version: "v1" }));

  const mgr = createAppServerManager({
    cwd: dir,
    stdout: { write() {} },
    stderr: { write() {} },
  });

  try {
    const p1 = mgr.restart(script);
    // Wait until the first spawn has actually started and written its PID.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const txt = await readFile(pidLog, "utf8").catch(() => "");
      if (txt.trim().length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // Trigger 5 rapid saves while restart #1 is running.
    await writeFile(script, makeServerScript({ delayMs: 30, pidLogPath: pidLog, version: "v2" }));
    mgr.restart(script);
    mgr.restart(script);
    mgr.restart(script);
    mgr.restart(script);
    const pLast = mgr.restart(script);
    await Promise.all([p1, pLast]);

    assert.equal(mgr.state, "ready");
    const pids = (await readFile(pidLog, "utf8")).trim().split("\n").map(Number);
    assert.equal(pids.length, 2, `expected exactly 2 spawns (in-progress + 1 more), got ${pids.length}: ${pids}`);
    assert.equal(isAlive(pids[0]), false);
    assert.equal(isAlive(pids[1]), true);
    assert.equal(mgr.pid, pids[1]);
  } finally {
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("100 restarts in a row leave exactly one server process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-app-100-"));
  const script = join(dir, "main.mjs");
  const pidLog = join(dir, "pids.txt");
  await writeFile(script, makeServerScript({ delayMs: 5, pidLogPath: pidLog, version: "v100" }));

  const mgr = createAppServerManager({
    cwd: dir,
    stdout: { write() {} },
    stderr: { write() {} },
  });

  try {
    let last;
    for (let i = 0; i < 100; i++) {
      last = mgr.restart(script);
      if (i % 10 === 0) await new Promise((r) => setTimeout(r, 5));
    }
    const st = await last;
    assert.equal(st.status, "ready");

    const pids = [...new Set((await readFile(pidLog, "utf8")).trim().split("\n").map(Number))];
    const alive = pids.filter((p) => isAlive(p));
    assert.deepEqual(alive, [mgr.pid], `expected exactly 1 alive server PID (${mgr.pid}), found ${JSON.stringify(alive)}`);
  } finally {
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("waitForTarget holds POST requests across restart and delivers each exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-app-hold-"));
  const script = join(dir, "main.mjs");
  const submitLog = join(dir, "submits.txt");
  await writeFile(script, makeServerScript({ delayMs: 80, submitLogPath: submitLog, version: "v1" }));

  const mgr = createAppServerManager({
    cwd: dir,
    stdout: { write() {} },
    stderr: { write() {} },
  });

  const front = createServer(async (req, res) => {
    const up = await mgr.waitForTarget();
    if (!up.ok) {
      res.writeHead(502);
      res.end("down");
      return;
    }
    await proxyHttp(req, res, up.target);
  });
  const frontPort = await new Promise((ok) => front.listen(0, "127.0.0.1", () => ok(front.address().port)));

  try {
    await mgr.restart(script);
    await writeFile(script, makeServerScript({ delayMs: 80, submitLogPath: submitLog, version: "v2" }));
    const restartP = mgr.restart(script);

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fetch(`http://127.0.0.1:${frontPort}/submit`, {
          method: "POST",
          body: `token-${i}`,
        }).then((r) => r.json())
      )
    );
    await restartP;

    for (let i = 0; i < 5; i++) {
      assert.equal(responses[i].ok, true);
      assert.equal(responses[i].version, "v2");
      assert.equal(responses[i].body, `token-${i}`);
    }
    const logged = (await readFile(submitLog, "utf8")).trim().split("\n").sort();
    assert.deepEqual(logged, ["token-0", "token-1", "token-2", "token-3", "token-4"]);
  } finally {
    await new Promise((ok) => { front.closeAllConnections?.(); front.close(ok); });
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports startup crash, mid-run crash, and timeout cleanly and recovers on next restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-app-crash-"));
  const script = join(dir, "main.mjs");
  const crashes = [];
  const mgr = createAppServerManager({
    cwd: dir,
    readyTimeoutMs: 250,
    stdout: { write() {} },
    stderr: { write() {} },
    onCrash(e) { crashes.push(e); },
  });

  try {
    // 1. Startup crash (even exit 0 without binding PORT is a crash since compiler only starts Server apps).
    await writeFile(script, `process.stderr.write("bad config\\n"); process.exit(1);\n`);
    const st1 = await mgr.restart(script);
    assert.equal(st1.status, "crashed");
    assert.equal(st1.error.code, "E_SERVER_CRASH");
    assert.match(st1.error.frame, /bad config/);

    // 2. Startup timeout (never listens).
    await writeFile(script, `setInterval(() => {}, 1000);\n`);
    const st2 = await mgr.restart(script);
    assert.equal(st2.status, "crashed");
    assert.equal(st2.error.code, "E_SERVER_TIMEOUT");
    assert.equal(mgr.pid, null);

    // 3. Recovery + mid-run crash + recovery.
    await writeFile(script, makeServerScript({ version: "ok" }));
    const st3 = await mgr.restart(script);
    assert.equal(st3.status, "ready");
    const up = await mgr.waitForTarget();
    assert.equal(up.ok, true);

    await fetch(`http://127.0.0.1:${up.target.port}/crash`).catch(() => {});
    const deadline = Date.now() + 3000;
    while (crashes.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(crashes.length, 1);
    assert.equal(crashes[0].code, "E_SERVER_CRASH");
    assert.match(crashes[0].frame, /fatal boom/);
    assert.equal(mgr.state, "crashed");

    // Next save recovers.
    const st4 = await mgr.restart(script);
    assert.equal(st4.status, "ready");
  } finally {
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("restart drains in-flight tracked target leases before stopping the old app server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bls-app-drain-"));
  const script = join(dir, "main.mjs");
  const submitLog = join(dir, "submits.txt");
  await writeFile(script, makeServerScript({ submitLogPath: submitLog, version: "v1" }));

  const mgr = createAppServerManager({
    cwd: dir,
    stdout: { write() {} },
    stderr: { write() {} },
  });

  try {
    const st1 = await mgr.restart(script);
    assert.equal(st1.status, "ready");
    const oldPid = mgr.pid;

    // Acquire a tracked lease right before restart() starts stopping the old server.
    const up = await mgr.waitForTarget({ track: true });
    assert.equal(up.ok, true);

    await writeFile(script, makeServerScript({ submitLogPath: submitLog, version: "v2" }));
    const restartP = mgr.restart(script);

    // Yield once so restart() enters stopCurrent({ drain: true }); the old server must stay alive.
    await Promise.resolve();
    assert.equal(isAlive(oldPid), true, "old server must stay alive while tracked request is in flight");

    // Proxy the request to the old target after restart() was already requested.
    const res = await fetch(`http://${up.target.hostname}:${up.target.port}/submit`, {
      method: "POST",
      body: "inflight-before-restart",
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.version, "v1");
    assert.equal(data.body, "inflight-before-restart");

    up.release();
    const st2 = await restartP;
    assert.equal(st2.status, "ready");
    assert.equal(isAlive(oldPid), false, "old server must exit after in-flight request drains");
    assert.notEqual(mgr.pid, oldPid);

    const logged = (await readFile(submitLog, "utf8")).trim().split("\n");
    assert.deepEqual(logged, ["inflight-before-restart"]);
  } finally {
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseDotenv and loadDotenvEnv load .env and .env.local underneath process.env", async () => {
  const parsed = parseDotenv(
    '\uFEFFAPP_ORIGIN=http://127.0.0.1:5173 # 한글 주석\n# comment\nexport QUOTED="안녕\\n세상"\nSINGLE=\'한국어 # 유지\'\nBAD KEY=1\n',
  );
  assert.deepEqual(parsed, {
    APP_ORIGIN: "http://127.0.0.1:5173",
    QUOTED: "안녕\n세상",
    SINGLE: "한국어 # 유지",
  });

  const dir = await mkdtemp(join(tmpdir(), "bls-dotenv-"));
  const mgr = createAppServerManager({ cwd: dir, stdout: { write() {} }, stderr: { write() {} } });
  try {
    await writeFile(join(dir, ".env"), "FROM_ENV=base\nOVERRIDE_ME=from_env\nPROCESS_WINS=from_env\n");
    await writeFile(join(dir, ".env.local"), "OVERRIDE_ME=from_local\nONLY_LOCAL=yes\n");

    const merged = loadDotenvEnv(dir, { PROCESS_WINS: "from_process" });
    assert.equal(merged.FROM_ENV, "base");
    assert.equal(merged.OVERRIDE_ME, "from_local");
    assert.equal(merged.ONLY_LOCAL, "yes");
    assert.equal(merged.PROCESS_WINS, "from_process");

    // Keys injected into process.env after launch (e.g., Bun startup .env auto-load) must not shadow .env/.env.local.
    const filtered = loadDotenvEnv(dir, {
      PROCESS_WINS: "from_process",
      OVERRIDE_ME: "stale_bun_autoload",
      DELETED_FROM_DOTENV: "stale_bun_autoload",
      BLS_HOST_ENV_KEYS: JSON.stringify(["PROCESS_WINS"]),
    });
    assert.equal(filtered.PROCESS_WINS, "from_process");
    assert.equal(filtered.OVERRIDE_ME, "from_local");
    assert.equal(filtered.DELETED_FROM_DOTENV, undefined);
    assert.equal(filtered.BLS_HOST_ENV_KEYS, undefined);

    const script = join(dir, "env_server.mjs");
    await writeFile(script, `
import { createServer } from "node:http";
const srv = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    fromEnv: process.env.FROM_ENV,
    overrideMe: process.env.OVERRIDE_ME,
    onlyLocal: process.env.ONLY_LOCAL,
  }));
});
const stop = () => { srv.close(() => process.exit(0)); setTimeout(() => process.exit(0), 50).unref(); };
process.on("SIGTERM", stop);
if (process.env.BLS_WATCH_STDIN === "1") { process.stdin.resume(); process.stdin.once("end", stop); process.stdin.once("close", stop); }
srv.listen(Number(process.env.PORT), process.env.HOST || "127.0.0.1");
`);
    const st = await mgr.restart(script);
    assert.equal(st.status, "ready");
    const up = await mgr.waitForTarget();
    const body = await (await fetch(`http://${up.target.hostname}:${up.target.port}/`)).json();
    assert.deepEqual(body, { fromEnv: "base", overrideMe: "from_local", onlyLocal: "yes" });
  } finally {
    await mgr.close();
    await rm(dir, { recursive: true, force: true });
  }
});
