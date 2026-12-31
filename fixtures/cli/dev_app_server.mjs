// `bls dev` with a project that has its own server: examples/board, edited while a person uses it.
// Usage: node dev_app_server.mjs --bls PATH --browser chromium|webkit|firefox
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch } from "../../scripts/browser.mjs";

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const browserName = arg("--browser");
process.env.BLS_BROWSER = browserName;
const dir = await mkdtemp(join(tmpdir(), "bls-dev-app-"));
await cp(resolve(import.meta.dirname, "../../examples/board"), dir, { recursive: true, filter: (f) => !/[\\/](out|\.bls)$/.test(f) });

const port = await new Promise((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });
const dev = spawn(resolve(arg("--bls")), ["dev", "--port", String(port)], { cwd: dir, env: { ...process.env, BOARD_DB: join(dir, "board.sqlite") }, stdio: ["ignore", "pipe", "pipe"] });
let said = "";
const listeners = new Set();
for (const s of [dev.stdout, dev.stderr]) s.on("data", (d) => { said += d; for (const f of [...listeners]) f(); });
// Waits until the terminal has said this after `from`.
const says = (what, from = 0) => new Promise((done, failed) => {
  const look = () => { const m = said.slice(from).match(what); if (m) { clearTimeout(timer); listeners.delete(look); done(m); } };
  const timer = setTimeout(() => { listeners.delete(look); failed(new Error(`never said ${what}; said:\n${said}`)); }, 20000);
  listeners.add(look);
  look();
});
const edit = async (file, from, to) => {
  const text = await readFile(join(dir, file), "utf8");
  assert.ok(text.includes(from), `${file} has no ${from}`);
  const at = said.length;
  await writeFile(join(dir, file), text.replace(from, () => to));
  return at;
};

let browser;
try {
  const base = (await says(/listening on (http:\S+?)\/?\n/))[1];
  browser = await launch();
  const context = await browser.newContext();
  context.setDefaultTimeout(15000);
  const errors = [];
  context.on("weberror", (e) => errors.push(String(e.error())));
  const refused = [];
  context.on("console", (m) => { if (/Content Security Policy|Content-Security-Policy/.test(m.text())) refused.push(m.text()); });
  const page = await context.newPage();

  // The server's pages, API, database, and public/ files.
  await page.goto(base + "/signup");
  await page.fill("#auth-name", "ann");
  await page.fill("#auth-password", "password123");
  await page.click('button[type="submit"]');
  await page.waitForSelector("#new-task-btn");
  assert.equal((await fetch(base + "/style.css")).status, 200);

  // A view changes: the page stays and keeps what was typed.
  await page.click("#new-task-btn");
  await page.fill("#task-title", "typed before the edit");
  let at = await edit("views/task_form.blsx", ">New task<", ">A new task<");
  await page.waitForFunction(() => document.querySelector("#new-task-heading")?.textContent === "A new task");
  assert.equal(await page.inputValue("#task-title"), "typed before the edit");
  await says(/updated in \d+ ms/, at);

  // The server changes: it starts again, and the session in the database is still there.
  const again = page.waitForEvent("load");
  at = await edit("main.bls", "There is nothing here.", "Nothing is here.");
  await says(/reloaded in \d+ ms/, at);
  await again;
  await page.waitForSelector("#new-task-heading");
  const missing = await page.evaluate(async () => { const r = await fetch("/api/none"); return r.status + " " + await r.text(); });
  assert.equal(missing, "404 Nothing is here.");

  // A mistake in the server: the terminal and the page say so, and the last good server still answers.
  at = await edit("main.bls", "async fn handle_users() -> Response", "async fn handle_users() -> i32");
  await says(/main\.bls:\d+:\d+: E_TYPE/, at);
  await page.waitForFunction(() => [...document.querySelectorAll("*")].some((e) => e.shadowRoot?.textContent.includes("E_TYPE")));
  assert.equal(await page.evaluate(async () => (await fetch("/api/me")).status), 200);
  at = await edit("main.bls", "async fn handle_users() -> i32", "async fn handle_users() -> Response");
  await says(/(reloaded|no mistakes) in \d+ ms/, at);

  // A server that does not start says why, and the next save helps.
  at = await edit("main.bls", 'Env.get("BOARD_DB") ?? "board.sqlite"', '"/no/such/dir/x.sqlite"');
  await says(/E_SERVER_CRASH/, at);
  at = await edit("main.bls", '"/no/such/dir/x.sqlite"', 'Env.get("BOARD_DB") ?? "board.sqlite"');
  await says(/reloaded in \d+ ms/, at);
  // Another tab, since this one loads itself again.
  const tab = await context.newPage();
  await tab.goto(base + "/");
  await tab.waitForSelector("#new-task-btn");
  assert.deepEqual(errors, []);
  assert.deepEqual(refused, []);
  console.log(`ALL PASS (${browserName})`);
} finally {
  await browser?.close();
  if (dev.exitCode === null) {
    const ended = new Promise((done) => dev.once("exit", done));
    dev.kill("SIGTERM");
    await ended;
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 10 });
}
