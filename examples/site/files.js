import { readdir, readFile } from "node:fs/promises";

// Beside the project's own files, not beside this one: the build runs a copy of it.
const DIR = "content/";

export async function read_all() {
  const names = (await readdir(DIR)).filter((n) => n.endsWith(".json")).sort();
  return Promise.all(names.map(async (n) => ({ slug: n.slice(0, -5), ...JSON.parse(await readFile(DIR + n, "utf8")) })));
}
