import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { release } from "node:os";
import { chromium } from "playwright-core";
import { readCompactObservation } from "../semantic-observation.mjs";

const base = "6f29125";
const source = execFileSync("git", ["show", `${base}:agent/semantic-observation.mjs`], { cwd: new URL("../..", import.meta.url) });
const { readCompactObservation: previous } = await import(`data:text/javascript;base64,${source.toString("base64")}`);
const pairs = 60, warmupPairs = 12;

function directory(distinct) {
  const rows = Array.from({ length: 1200 }, (_, index) => `
    <article><p>Member ${index % distinct}</p><p>Details available</p><p>Updated today</p></article>`).join("");
  return `<!doctype html><meta charset="utf-8"><h1>Member directory</h1>
    <p hidden>Details available</p><p hidden>Hidden message</p>
    <input aria-label="Find member" value="Private value"><section>${rows}</section>
    <iframe title="Details" src="/outer"></iframe><script>
      document.querySelector('input').focus();
    </script>`;
}

const pages = {
  "/small": '<!doctype html><h1>Directory</h1><p>Ready</p><button>Open</button>',
  "/repeated": directory(12),
  "/capped": directory(1200),
  "/outer": '<!doctype html><iframe title="Inner details" src="/inner"></iframe>',
  "/inner": `<!doctype html><div id="host"></div><script>
    document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML =
      '<div role="dialog" aria-label="Member details"><button>Open member</button><p>Shadow message</p></div>';
  </script>`,
};

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return { medianMs: +((sorted[middle - 1] + sorted[middle]) / 2).toFixed(2),
    p95Ms: +(sorted[Math.ceil(sorted.length * 0.95) - 1]).toFixed(2) };
}

async function measure(page, url, fixture) {
  await page.goto(url, { waitUntil: "load" });
  if (url === "https://playwright.dev/docs/locators") {
    // The static page renders before the search control gains its hydrated name.
    await page.getByRole("button", { name: /Search.*Control\+k/ }).waitFor();
  }
  if (fixture === "/repeated" || fixture === "/capped") {
    await page.frameLocator('iframe[title="Details"]').frameLocator('iframe[title="Inner details"]')
      .getByRole("button", { name: "Open member" }).waitFor();
  }
  const mainElements = await page.locator("*").count();
  const root = page.locator(":root");
  const options = { details: true, summaryOnly: true };
  const capture = reader => root.evaluate(reader, options, { timeout: 5000 });
  const oldTimes = [], newTimes = [];
  let summary, oldBytes, newBytes;
  for (let pair = -warmupPairs; pair < pairs; pair++) {
    const readers = pair % 2 ? [readCompactObservation, previous] : [previous, readCompactObservation];
    const results = new Map();
    for (const reader of readers) {
      const start = performance.now();
      const value = await capture(reader);
      const elapsed = performance.now() - start;
      if (pair >= 0) (reader === previous ? oldTimes : newTimes).push(elapsed);
      results.set(reader, value);
    }
    const oldJson = JSON.stringify(results.get(previous));
    summary = results.get(readCompactObservation);
    const newJson = JSON.stringify(summary);
    if (newJson !== oldJson) {
      const changed = Object.keys(summary).filter(key => JSON.stringify(summary[key]) !== JSON.stringify(results.get(previous)[key]));
      assert.fail(`Observation changed on ${url} at pair ${pair} (${changed.join(", ")})`);
    }
    oldBytes = Buffer.byteLength(oldJson);
    newBytes = Buffer.byteLength(newJson);
  }
  if (fixture === "/repeated" || fixture === "/capped") {
    assert.ok(summary.controls.some(control => control.name === "Open member" && control.frame === "main/1/1"));
    assert.deepEqual(summary.dialogs, ["Member details"]);
    assert.deepEqual(summary.focus, { role: "textbox", name: "Find member" });
    assert.equal(summary.truncated, fixture === "/capped");
    assert.ok(summary.text.includes("Details available"));
    assert.equal(summary.text.includes("Shadow message"), fixture === "/repeated");
    assert.ok(!summary.text.includes("Hidden message") && !summary.text.includes("Private value"));
  }
  // Ignore the loopback server's ephemeral port in the cross-platform fingerprint only.
  const normalized = JSON.stringify({ ...summary, url: fixture ?? summary.url });
  const fingerprint = createHash("sha256").update(normalized).digest("hex");
  console.log(JSON.stringify({ page: fixture ?? page.url(), mainElements, pairs, warmupPairs,
    controls: summary.controls.length, text: summary.text.length, truncated: summary.truncated, fingerprint,
    old: { ...stats(oldTimes), bytes: oldBytes }, new: { ...stats(newTimes), bytes: newBytes } }));
}

const server = createServer((request, response) => {
  const html = Object.hasOwn(pages, request.url) ? pages[request.url] : "";
  response.writeHead(html ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
  response.end(html);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.VELA_CHROMIUM_EXECUTABLE, headless: true, chromiumSandbox: true });
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, kernel: release(), node: process.version, chromium: browser.version(), base }));
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  for (const path of ["/small", "/repeated", "/capped"]) {
    await measure(page, `http://127.0.0.1:${server.address().port}${path}`, path);
  }
  if (process.argv[2]) await measure(page, process.argv[2]);
} finally {
  try { await browser?.close(); }
  finally { server.close(); }
}
