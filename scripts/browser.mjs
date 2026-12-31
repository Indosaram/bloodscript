// The browser that the page tests use: Chromium, or the one that BLS_BROWSER names.
import { createRequire } from "node:module";
const engines = createRequire(process.env.BLS_PLAYWRIGHT ?? process.cwd() + "/")("playwright-core");
export const launch = () => engines[process.env.BLS_BROWSER ?? "chromium"].launch();
