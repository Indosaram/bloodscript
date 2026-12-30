// The browser that the page tests use: Chromium, or the one that BS_BROWSER names.
import { createRequire } from "node:module";
const engines = createRequire(process.env.BS_PLAYWRIGHT ?? process.cwd() + "/")("playwright-core");
export const launch = () => engines[process.env.BS_BROWSER ?? "chromium"].launch();
