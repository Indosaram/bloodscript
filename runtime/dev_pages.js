// Renders static pages (pages/**/*.blsx) on demand in `bls dev` using a worker process per build.
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";

const WORKER_FLAG = "--bls-dev-pages-worker";
const SELF_PATH = fileURLToPath(import.meta.url);
const ISLANDS_MARKER = '<script type="application/json" id="bls-islands">';

const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const formatError = (e, Fail) => (Fail && e instanceof Fail ? "failed with " + inspect(e.value) : e?.message ?? String(e));

// Normalizes a request URL or pathname to the static output path produced by fileOf().
export function urlToPath(url) {
  let raw = String(url ?? "/");
  const q = raw.search(/[?#]/);
  if (q >= 0) raw = raw.slice(0, q);
  if (/^https?:\/\//i.test(raw)) {
    try { raw = new URL(raw).pathname; } catch { return null; }
  }
  let pathname;
  try { pathname = decodeURIComponent(raw); } catch { return null; }
  if (!pathname.startsWith("/")) pathname = "/" + pathname;
  if (pathname === "/") return "index.html";
  const trailingSlash = pathname.endsWith("/");
  const body = pathname.slice(1, trailingSlash ? -1 : undefined);
  if (body === "") return null;
  const segs = body.split("/");
  if (segs.some((s) => s === "" || s === "." || s === ".." || /[\\?#%\x00-\x1f]/.test(s))) return null;
  if (trailingSlash) return body + "/index.html";
  if (body.endsWith(".html")) return body;
  return body + "/index.html";
}

// Injects the dev client module script before any island bootstrap or </body>.
export function injectDevClient(html, clientScript = "/@bls/client.js") {
  if (!clientScript) return html;
  const tag = '<script type="module" src="' + escHtml(clientScript) + '"></script>';
  const islandsAt = html.indexOf(ISLANDS_MARKER);
  if (islandsAt >= 0) return html.slice(0, islandsAt) + tag + html.slice(islandsAt);
  const lower = html.toLowerCase();
  const bodyEnd = lower.lastIndexOf("</body>");
  if (bodyEnd >= 0) return html.slice(0, bodyEnd) + tag + html.slice(bodyEnd);
  const htmlEnd = lower.lastIndexOf("</html>");
  if (htmlEnd >= 0) return html.slice(0, htmlEnd) + tag + html.slice(htmlEnd);
  return html + tag;
}

function errorHtml(file, message, clientScript) {
  const heading = file ? `${file}: ${message}` : message;
  const body = `<!doctype html>\n<html><head><meta charset="utf-8"><title>Error</title></head><body><pre>${escHtml(heading)}</pre></body></html>\n`;
  return injectDevClient(body, clientScript);
}

// Lists pages/**/*.blsx inferred from compiled modules under <serverDir>/modules/pages when no page list is given.
async function discoverPages(serverDir) {
  const base = join(serverDir, "modules", "pages");
  if (!existsSync(base)) return [];
  const out = [];
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.isDirectory()) await walk(join(dir, e.name), prefix + e.name + "/");
      else if (e.isFile() && e.name.endsWith(".js")) out.push("pages/" + prefix + e.name.slice(0, -3) + ".blsx");
    }
  };
  await walk(base, "");
  return out;
}

function parsePage(file) {
  const [before, param, after] = file.slice("pages/".length, -".blsx".length).split(/[\[\]]/);
  return { file, before, param, after };
}

function candidateRoutes(targetPath) {
  if (targetPath === "404.html") return ["404"];
  if (targetPath === "index.html") return ["index"];
  if (targetPath.endsWith("/index.html")) {
    return [targetPath.slice(0, -"/index.html".length), targetPath.slice(0, -".html".length)];
  }
  return [];
}

function matchesPattern(entry, routes) {
  const minLen = entry.before.length + entry.after.length;
  for (const r of routes) {
    if (r.length > minLen && r.startsWith(entry.before) && r.endsWith(entry.after)) return true;
  }
  return false;
}

// Creates a dev-mode static page renderer backed by one worker process per build.
// Options: { serverDir, pages?, cwd?, clientScript?, islandScript? }
export function createDevPages(options) {
  if (!options?.serverDir) throw new Error("createDevPages: serverDir is required");
  const serverDir = resolve(options.serverDir);
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const clientScript = options.clientScript === undefined ? "/@bls/client.js" : options.clientScript;
  const islandScript = options.islandScript === undefined ? "/islands/start.js" : options.islandScript;
  let pages = options.pages ? [...options.pages] : null;
  let generation = 0;
  let nextId = 1;
  let worker = null;
  let closed = false;

  const stopWorker = (w) => {
    if (!w || w.stopping) return w?.exited ?? Promise.resolve();
    w.stopping = true;
    try { w.child.stdin.end(); } catch {}
    const timer = setTimeout(() => { try { w.child.kill("SIGKILL"); } catch {} }, 1000);
    timer.unref?.();
    w.exited.finally(() => clearTimeout(timer));
    return w.exited;
  };

  const spawnWorker = (gen, pageList) => {
    const child = spawn(process.execPath, [SELF_PATH, WORKER_FLAG], {
      cwd,
      stdio: ["pipe", "inherit", "inherit", "pipe"],
      env: {
        ...process.env,
        BLS_DEV_PAGES_CONFIG: JSON.stringify({ serverDir, pages: pageList, clientScript, islandScript }),
      },
    });
    child.stdin.on("error", () => {});
    const pending = new Map();
    let buf = "";
    let resolveExit;
    const exited = new Promise((r) => { resolveExit = r; });
    const w = { gen, child, pending, exited, stopping: false, dead: false };

    const failPending = (err) => {
      for (const [, p] of pending) p.reject(err);
      pending.clear();
    };

    child.stdio[3].setEncoding("utf8");
    child.stdio[3].on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const req = pending.get(msg.id);
        if (!req) continue;
        pending.delete(msg.id);
        req.resolve(msg.result);
      }
    });

    child.on("error", (err) => {
      w.dead = true;
      if (worker === w) worker = null;
      failPending(err);
      resolveExit();
    });
    child.on("exit", (code, signal) => {
      w.dead = true;
      if (worker === w) worker = null;
      const err = new Error(`dev pages worker exited (code=${code}, signal=${signal})`);
      err.reloaded = w.stopping;
      failPending(err);
      resolveExit();
    });

    return w;
  };

  const ensureWorker = () => {
    if (closed) throw new Error("dev pages renderer is closed");
    if (!worker || worker.dead || worker.stopping) {
      worker = spawnWorker(generation, pages);
    }
    return worker;
  };

  async function render(url) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const w = ensureWorker();
      const id = nextId++;
      try {
        return await new Promise((res, rej) => {
          w.pending.set(id, { resolve: res, reject: rej });
          w.child.stdin.write(JSON.stringify({ id, url }) + "\n", (err) => {
            if (err) {
              w.pending.delete(id);
              rej(err);
            }
          });
        });
      } catch (e) {
        // If reload() retired this worker while the request was in flight, retry once on the new worker.
        if (e?.reloaded && !closed && attempt === 0) continue;
        const message = e?.message ?? String(e);
        return {
          status: 500,
          html: errorHtml("", message, clientScript),
          file: "",
          error: { file: "", message, stack: e?.stack ?? "" },
        };
      }
    }
  }

  function reload(nextPages) {
    if (nextPages !== undefined) pages = nextPages ? [...nextPages] : null;
    generation++;
    const old = worker;
    worker = null;
    return old ? stopWorker(old) : Promise.resolve();
  }

  function close() {
    closed = true;
    const old = worker;
    worker = null;
    return old ? stopWorker(old) : Promise.resolve();
  }

  return { render, reload, close };
}

// --- Worker entry point (runs inside the per-build child process) ---

async function runWorker() {
  const cfg = JSON.parse(process.env.BLS_DEV_PAGES_CONFIG || "{}");
  const { serverDir, clientScript, islandScript } = cfg;
  const runtimeBase = existsSync(join(serverDir, "runtime", "html.js"))
    ? join(serverDir, "runtime")
    : join(SELF_PATH, "..");
  const loadRt = (name) => import(pathToFileURL(join(runtimeBase, name)).href);
  const [{ renderToStatic }, { serverServices }, { Fail }, { fileOf, checkPath }] = await Promise.all([
    loadRt("html.js"),
    loadRt("server.js"),
    loadRt("core.js"),
    loadRt("site.js"),
  ]);

  const ctx = serverServices();
  const pageList = cfg.pages ?? await discoverPages(serverDir);
  const staticRoutes = new Map();
  const dynamicPages = [];
  let staticCollision = null;

  for (const file of pageList) {
    const parsed = parsePage(file);
    if (parsed.param === undefined) {
      const path = fileOf(parsed.before);
      if (staticRoutes.has(path) && !staticCollision) {
        staticCollision = { file, message: `${staticRoutes.get(path).file} makes ${path} too` };
      } else {
        staticRoutes.set(path, { file, route: parsed.before, path, props: {} });
      }
    } else {
      dynamicPages.push({ ...parsed, loaded: null });
    }
  }

  const moduleCache = new Map();
  const loadModule = (file) => {
    let p = moduleCache.get(file);
    if (!p) {
      const jsPath = join(serverDir, "modules", file.replace(/\.[^./]+$/, ".js"));
      p = import(pathToFileURL(jsPath).href);
      moduleCache.set(file, p);
    }
    return p;
  };

  const loadDynamic = (entry) => {
    if (!entry.loaded) {
      entry.loaded = (async () => {
        const mod = await loadModule(entry.file);
        const values = await (mod.paths.takesServices ? mod.paths(ctx) : mod.paths());
        const map = new Map();
        for (const v of values) {
          const route = entry.before + checkPath(v) + entry.after;
          const path = fileOf(route);
          if (staticRoutes.has(path)) throw new Error(`${staticRoutes.get(path).file} makes ${path} too`);
          if (map.has(path)) throw new Error(`${entry.file} makes ${path} too`);
          map.set(path, {
            file: entry.file,
            route,
            path,
            props: { [entry.param === "tag" ? "tag$" : entry.param]: v },
            App: mod.App,
          });
        }
        return map;
      })();
    }
    return entry.loaded;
  };

  async function renderMatched(match, status) {
    const App = match.App ?? (await loadModule(match.file)).App;
    const raw = await renderToStatic(App, ctx, match.props, { title: match.route, script: islandScript });
    return {
      status,
      html: injectDevClient(raw, clientScript),
      file: match.file,
      route: match.route,
      path: match.path,
    };
  }

  async function handleUrl(url) {
    if (staticCollision) {
      return {
        status: 500,
        html: errorHtml(staticCollision.file, staticCollision.message, clientScript),
        file: staticCollision.file,
        error: { file: staticCollision.file, message: staticCollision.message, stack: "" },
      };
    }
    const targetPath = urlToPath(url);
    let currentFile = "";
    try {
      if (targetPath !== null) {
        const routes = candidateRoutes(targetPath);
        let match = staticRoutes.get(targetPath) ?? null;
        for (const dyn of dynamicPages) {
          if (!matchesPattern(dyn, routes)) continue;
          currentFile = dyn.file;
          const map = await loadDynamic(dyn);
          const hit = map.get(targetPath);
          if (hit) {
            if (match) throw new Error(`${match.file} makes ${targetPath} too`);
            match = hit;
          }
        }
        if (match) {
          currentFile = match.file;
          return await renderMatched(match, 200);
        }
      }
      const notFound = staticRoutes.get("404.html");
      if (notFound) {
        currentFile = notFound.file;
        return await renderMatched(notFound, 404);
      }
      return null;
    } catch (e) {
      const message = formatError(e, Fail);
      return {
        status: 500,
        html: errorHtml(currentFile, message, clientScript),
        file: currentFile,
        error: { file: currentFile, message, stack: e?.stack ?? "" },
      };
    }
  }

  const out = createWriteStream(null, { fd: 3 });
  let inFlight = 0;
  let stdinClosed = false;
  let exitTimer = null;
  const maybeExit = () => {
    if (stdinClosed && inFlight === 0) {
      if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
      out.end(() => process.exit(0));
    }
  };
  const onStdinEnd = () => {
    stdinClosed = true;
    if (inFlight === 0) {
      maybeExit();
      return;
    }
    if (!exitTimer) {
      const graceRaw = Number(process.env.BLS_DEV_PAGES_EXIT_GRACE_MS);
      const graceMs = Number.isFinite(graceRaw) && graceRaw > 0 ? graceRaw : 5000;
      exitTimer = setTimeout(() => process.exit(0), graceMs);
      exitTimer.unref?.();
    }
  };

  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req;
      try { req = JSON.parse(line); } catch { continue; }
      inFlight++;
      handleUrl(req.url)
        .then((result) => {
          out.write(JSON.stringify({ id: req.id, result }) + "\n");
        })
        .catch((e) => {
          const message = formatError(e, Fail);
          out.write(JSON.stringify({
            id: req.id,
            result: { status: 500, html: errorHtml("", message, clientScript), file: "", error: { file: "", message, stack: e?.stack ?? "" } },
          }) + "\n");
        })
        .finally(() => {
          inFlight--;
          maybeExit();
        });
    }
  });
  process.stdin.on("end", onStdinEnd);
  process.stdin.on("close", onStdinEnd);
}

if (process.argv.includes(WORKER_FLAG)) {
  runWorker().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
