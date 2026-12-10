// Render pitch.html to cenote-pitch.pdf with the app's Playwright Chromium.
// Run from the repo root: node pitch/render.mjs
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(resolve(here, "..", "app", "package.json"))("playwright");
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto(pathToFileURL(resolve(here, "pitch.html")).href);
await page.pdf({ path: resolve(here, "cenote-pitch.pdf"), width: "1280px", height: "720px", printBackground: true });
await browser.close();
console.log("wrote pitch/cenote-pitch.pdf");
