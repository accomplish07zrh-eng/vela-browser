import { readCompactObservation, staleRef, waitForVisibleText } from "./semantic-observation.mjs";

export const stepFields = { goto: ["url"], fill: ["ref", "value"], click: ["ref"], waitFor: ["text"], snapshot: [] };

export function validateRound({ steps, screenshot }) {
  const invalid = message => { throw Object.assign(new Error(message), { code: "invalid_params" }); };
  if (!Array.isArray(steps) || !steps.length || steps.length > 25
    || (screenshot !== undefined && typeof screenshot !== "boolean")) invalid("run takes 1 to 25 steps and an optional boolean screenshot");
  for (const step of steps) {
    if (!step || typeof step.action !== "string" || !Object.hasOwn(stepFields, step.action)) invalid("Unsupported step action");
    const fields = stepFields[step.action];
    if (fields.some(key => typeof step[key] !== "string") || Object.keys(step).some(key => key !== "action" && !fields.includes(key))) {
      invalid(`Invalid ${step.action} fields`);
    }
    if (step.action === "goto" && !["http:", "https:"].includes(URL.parse(step.url)?.protocol)) invalid("goto requires an HTTP or HTTPS URL");
    if ("ref" in step && !/^@e[1-9]\d*$/.test(step.ref)) invalid("Expected a snapshot ref such as @e1");
    if (step.action === "waitFor" && !step.text.trim()) invalid("waitFor requires visible text");
  }
}

function additions(before, after) {
  const counts = new Map();
  for (const value of before) {
    const key = JSON.stringify(value);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return after.filter(value => {
    const key = JSON.stringify(value);
    if (!counts.get(key)) return true;
    counts.set(key, counts.get(key) - 1);
    return false;
  }).slice(0, 20);
}

function pageDiff(before, after, events) {
  const diff = {};
  for (const key of ["url", "focus", "dialogs"]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) diff[key] = { from: before[key], to: after[key] };
  }
  const newText = additions(before.text, after.text);
  const newElements = additions(before.elements, after.elements);
  if (newText.length) diff.newText = newText;
  if (newElements.length) diff.newElements = newElements;
  if (events.length) diff.dialogEvents = events;
  return diff;
}

async function roundScreenshot(page) {
  const bytes = await page.screenshot({ type: "jpeg", quality: 45, scale: "css", timeout: 5000 });
  const viewport = page.viewportSize();
  if (viewport && viewport.width <= 800 && viewport.height <= 600) return bytes;
  // Desktop windows keep their actual size. Scale the captured pixels with Playwright's bundled codec.
  const { jpegjs } = await import("playwright-core/lib/utilsBundle");
  const image = jpegjs.decode(bytes, { useTArray: true });
  const scale = Math.min(800 / image.width, 600 / image.height);
  if (scale >= 1) return bytes;
  const { scaleImageToSize } = await import("playwright-core/lib/utils");
  const resized = scaleImageToSize(image, { width: image.width * scale, height: image.height * scale });
  return Buffer.from(jpegjs.encode(resized, 45).data);
}

export class HeadlessPage {
  constructor(page, refs) {
    this.page = page;
    this.refs = refs;
  }

  async observe(publish = false) {
    const frame = this.page.mainFrame(), locator = frame.locator(":root");
    const options = { details: true };
    const observation = publish ? await this.refs.observe(frame, locator, options, 5000)
      : await locator.evaluate(readCompactObservation, { ...options, summaryOnly: true }, { timeout: 5000 });
    const { controls, notices, ...summary } = observation;
    return { ...summary, elements: controls };
  }

  async act(step, signal) {
    const target = await this.refs.resolve(step.ref);
    try {
      signal?.throwIfAborted();
      if (!target.current()) throw staleRef(step.ref);
      if (step.action === "fill") await target.element.fill(step.value, { timeout: 5000 });
      else await target.element.click({ timeout: 5000 });
    } catch (error) {
      if (!target.current() || /not attached|execution context was destroyed|frame was detached/i.test(error.message)) throw staleRef(step.ref);
      throw error;
    } finally {
      await target.dispose();
    }
  }

  async run(options, dismissDialog = dialog => dialog.dismiss(), signal) {
    const events = [], pending = new Set();
    let dialogError;
    const onDialog = dialog => {
      if (signal?.aborted) return;
      if (events.length < 10) events.push({ type: dialog.type(), message: dialog.message().slice(0, 160) });
      const handled = dismissDialog(dialog).catch(error => { dialogError ??= error; }).finally(() => pending.delete(handled));
      pending.add(handled);
    };
    this.page.on("dialog", onDialog);
    let result;
    try {
      result = await this.runSteps(options, events, signal);
    } finally {
      this.page.off("dialog", onDialog);
      await Promise.all(pending);
    }
    if (dialogError) throw dialogError;
    return result;
  }

  async runSteps({ steps, screenshot }, events, signal) {
    signal?.throwIfAborted();
    const before = await this.observe();
    let snapshot;
    for (const [index, step] of steps.entries()) {
      signal?.throwIfAborted();
      try {
        switch (step.action) {
          case "goto":
            await this.page.goto(step.url, { waitUntil: "domcontentloaded", timeout: 20000 });
            break;
          case "fill":
          case "click":
            await this.act(step, signal);
            break;
          case "waitFor": {
            const text = step.text.replace(/\s+/g, " ").trim();
            const match = await this.page.waitForFunction(waitForVisibleText, text, { timeout: 10000, polling: 100 });
            await match.dispose();
            break;
          }
          case "snapshot":
            snapshot = await this.observe(true);
            break;
        }
      } catch (error) {
        throw Object.assign(new Error(`Step ${index + 1} (${step.action}): ${error.message.split("\n")[0]}`), { code: error.code || "step_failed" });
      }
    }
    signal?.throwIfAborted();
    const after = await this.observe();
    const result = { status: "ok", diff: pageDiff(before, after, events) };
    if (snapshot) result.snapshot = snapshot;
    if (screenshot) {
      signal?.throwIfAborted();
      const buffer = await roundScreenshot(this.page);
      result.screenshot = { mimeType: "image/jpeg", data: buffer.toString("base64") };
    }
    return result;
  }
}
