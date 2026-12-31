// Serves the packages in a directory as an npm registry, to install them before they are published: node npm-registry.mjs DIR PORT
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [dir, port] = process.argv.slice(2), files = new Map(), packages = new Map();
for (const file of readdirSync(dir).filter((f) => f.endsWith(".tgz"))) {
  const data = readFileSync(join(dir, file)), p = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { cwd: dir }));
  p.dist = { tarball: `http://localhost:${port}/-/${file}`, integrity: "sha512-" + createHash("sha512").update(data).digest("base64") };
  files.set("/-/" + file, data);
  packages.set("/" + p.name, { name: p.name, "dist-tags": { latest: p.version }, versions: { [p.version]: p } });
}
createServer((req, res) => {
  const path = decodeURIComponent(req.url), found = files.get(path) ?? (packages.has(path) ? JSON.stringify(packages.get(path)) : null);
  res.writeHead(found ? 200 : 404).end(found ?? "{}");
}).listen(Number(port), () => console.log("serving " + [...packages.keys()].join(" ")));
