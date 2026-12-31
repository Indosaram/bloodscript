// Writes the static pages while `bls build` runs.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { Fail } from "./core.js";
import { renderToStatic } from "./html.js";
import { serverServices } from "./server.js";

// "about" as "about/index.html", which every static host serves as /about/.
export const fileOf = (route) => (route === "404" || /(^|\/)index$/.test(route) ? route + ".html" : route + "/index.html");
// A value of paths() is part of a file name and of a URL. It may contain "/".
export function checkPath(v) {
  if (v.split("/").some((s) => s === "" || s === "." || s === ".." || /[\\?#%\x00-\x1f]/.test(s))) throw new Error("paths() gave " + JSON.stringify(v) + ", which cannot be part of a URL");
  return v;
}

// Each page is { file: "pages/posts/[slug].blsx", load }, where load imports its module. Returns whether all were made.
export async function writeSite(pages, dir, script) {
  const made = new Map(), ctx = serverServices();
  for (const { file, load } of pages) {
    try {
      const { App, paths } = await load();
      const [before, param, after] = file.slice("pages/".length, -".blsx".length).split(/[[\]]/);
      const values = param === undefined ? [""] : await (paths.takesServices ? paths(ctx) : paths());
      for (const v of values) {
        const route = param === undefined ? before : before + checkPath(v) + after, path = fileOf(route);
        if (made.has(path)) throw new Error(made.get(path) + " makes " + path + " too");
        made.set(path, file);
        const html = await renderToStatic(App, ctx, param === undefined ? {} : { [param === "tag" ? "tag$" : param]: v }, { title: route, script });
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), html);
      }
    } catch (e) {
      console.error(file + ": " + (e instanceof Fail ? "failed with " + inspect(e.value) : e?.stack ?? e));
      return false;
    }
  }
  return true;
}
