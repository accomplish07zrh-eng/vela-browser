import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const chromiumTest = { timeout: 45000, skip: process.versions.bun && !process.env.VELA_CHROMIUM_EXECUTABLE
  ? "Set VELA_CHROMIUM_EXECUTABLE to run the Chromium integration tests" : false };
const entry = fileURLToPath(new URL("./headless-stdio.mjs", import.meta.url));
const fixture = `<!doctype html><meta charset="utf-8"><h1>Fixture</h1><div id="host"></div>
  <button id="replace">Replace control</button><button id="original">Same name</button>
  <button id="reload">Reload child</button><div id="updates"></div><iframe src="/outer" width="500" height="275"></iframe>
  <script>
    const shadow = document.querySelector('#host').attachShadow({ mode: 'open' });
    shadow.innerHTML = '<input aria-label="Shadow field">';
    const input = shadow.querySelector('input');
    input.value = localStorage.getItem('saved') || '';
    if (input.value) document.querySelector('#updates').textContent = 'Profile has stored value';
    input.addEventListener('input', () => localStorage.setItem('saved', input.value));
    document.querySelector('#replace').onclick = () => {
      const element = document.querySelector('#original');
      element.replaceWith(element.cloneNode(true));
      document.querySelector('#original').onclick = () => document.querySelector('#updates').append('Replacement was clicked');
    };
    document.querySelector('#reload').onclick = () => document.querySelector('iframe').src = '/outer?reloaded';
  </script>`;
const controlBudget = `<!doctype html><meta charset="utf-8">
  <button onclick="document.getElementById('extra').hidden = false">Reveal overflow</button>
  ${'<article><button>Row action</button></article>'.repeat(79)}
  <button id="extra" hidden>Overflow control</button>
  <dialog open aria-label="Inventory notice"><p>Current inventory</p></dialog>`;
const outer = `<!doctype html><iframe src="/inner" width="425" height="175"></iframe>`;
const inner = `<!doctype html><div id="slot"></div><script>
  const shadow = document.querySelector('#slot').attachShadow({mode:'open'});
  shadow.innerHTML = '<button>Nested submit</button>';
  shadow.querySelector('button').onclick = () => {
    fetch('/hit');
    alert('Native receipt');
    setTimeout(() => top.document.querySelector('#updates').innerHTML =
      '<section role="dialog" aria-label="Confirmation"><p><span>Batch</span> <strong>finished</strong></p><button>Confirm details</button></section>', 45);
  };
</script>`;
const gatedClick = `<!doctype html><button id="target">Gated submit</button><p id="status"></p>
  <script>
    const button = document.querySelector('#target');
    button.disabled = location.search === '?disabled';
    button.onclick = () => fetch('/hit');
    fetch('/gate').then(response => response.text()).then(() => {
      document.querySelector('#status').textContent = 'Gate opened';
      button.disabled = false;
    });
  </script>`;

function startWorker(root, debug) {
  const child = spawn(process.execPath, [entry], {
    env: { ...process.env, VELA_PROFILE_ROOT: root, ...(debug && { DEBUG: "pw:api" }) }, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let stderr = "", sequence = 0;
  child.stderr.setEncoding("utf8").on("data", value => { stderr += value; });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  async function send(method, profileId, params = {}, id = `${child.pid}:${++sequence}`) {
    child.stdin.write(`${JSON.stringify({ id, method, params: { profileId, ...params } })}\n`);
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    return reply;
  }
  return {
    send,
    logs: () => stderr,
    async call(...args) {
      const reply = await send(...args);
      assert.equal(reply.error, undefined, JSON.stringify(reply));
      return reply.result;
    },
    async exit(signal) {
      if (child.exitCode === null && child.signalCode === null) {
        if (signal) child.kill(signal);
        else child.stdin.end();
      }
      const [code, exitedBy] = await closed;
      if (!signal && !exitedBy) assert.equal(code, 0, stderr);
    },
  };
}

async function setup(t) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "vela-headless-test-"));
  const workers = [];
  let hits = 0;
  const gate = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === "/hit") hits++;
    if (req.url === "/gate") {
      void gate.promise.then(() => res.end("open"));
      return;
    }
    const body = { "/gated-click": gatedClick, "/gated-click?disabled": gatedClick, "/fixture": fixture, "/control-budget": controlBudget, "/outer": outer, "/outer?reloaded": outer + "<p>Child reloaded</p>", "/inner": inner }[req.url];
    res.writeHead(body ? 200 : 204, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
  });
  server.listen(0, "127.0.0.1");
  t.after(async () => {
    const closed = await Promise.allSettled(workers.map(worker => worker.exit()));
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const path = relative(temp, await realpath(root));
    assert.match(path, /^vela-headless-test-[^\\/]+$/);
    assert.equal(isAbsolute(path), false);
    await eventually(() => {
      try { rmSync(root, { recursive: true, force: true }); return true; }
      catch (error) { if (!["EBUSY", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error; }
    }, 3000);
    const failed = closed.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  });
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { root, url: `${origin}/fixture`, origin, hits: () => hits, releaseGate: gate.resolve,
    worker(debug) { const worker = startWorker(root, debug); workers.push(worker); return worker; } };
}

const sample = { action: "snapshot" };
const goto = url => ({ action: "goto", url });
const click = ref => ({ action: "click", ref });
const fill = (ref, value) => ({ action: "fill", ref, value });
const waitFor = text => ({ action: "waitFor", text });
const refOf = (snapshot, name) => {
  const item = snapshot.elements.find(element => element.name === name);
  assert.match(item?.ref ?? "", /^@e[1-9]\d*$/, JSON.stringify(snapshot));
  return item.ref;
};

async function opened(worker, profileId) {
  const positive = { ok: true, profileId, status: "ok" };
  assert.deepEqual(await worker.call("create", profileId), positive);
  assert.deepEqual(await worker.call("open", profileId), positive);
}

async function eventually(check, maxWait = 12000) {
  const deadline = Date.now() + maxWait;
  do {
    const value = await check();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail("Condition did not become true");
}

function jpegSize(data) {
  assert.equal(data.readUInt16BE(0), 0xffd8);
  for (let offset = 2; offset + 9 < data.length;) {
    const marker = data.readUInt16BE(offset);
    if ([0xffc0, 0xffc1, 0xffc2].includes(marker)) return [data.readUInt16BE(offset + 7), data.readUInt16BE(offset + 5)];
    offset += 2 + data.readUInt16BE(offset + 2);
  }
  assert.fail("JPEG dimensions missing");
}

test("stdio validates the method, UUID and step fields and refuses another directory", { timeout: 15000 }, async t => {
  const { root, worker } = await setup(t), client = worker(), id = randomUUID();
  assert.equal((await client.send("eval", id)).error.code, "unknown_method");
  assert.equal((await client.send("delete", "../another-profile")).error.code, "invalid_params");
  assert.equal((await client.send("run", id, { steps: [goto("file:///etc/passwd")] })).error.code, "invalid_params");
  assert.equal((await client.send("run", id, { steps: [{ action: "eval", value: "1+1" }] })).error.code, "invalid_params");
  assert.equal((await client.send("run", id, { steps: [click("#button")] })).error.code, "invalid_params");
  await mkdir(join(root, id));
  assert.equal((await client.call("create", id)).reason, "directory_not_owned");
  assert.equal((await client.call("delete", id)).reason, "directory_not_owned");
  assert.ok((await stat(join(root, id))).isDirectory());
});

test("batches use real shadow and nested frame refs, return evidence, and never retarget stale refs", chromiumTest, async t => {
  const { url, worker, hits } = await setup(t), client = worker(), id = randomUUID();
  await opened(client, id);
  const entry = await client.call("run", id, { steps: [goto(url), waitFor("Fixture"), sample], screenshot: true });
  assert.deepEqual(entry.diff.url, { from: "about:blank", to: url });
  assert.equal(entry.screenshot.mimeType, "image/jpeg");
  assert.deepEqual(jpegSize(Buffer.from(entry.screenshot.data, "base64")), [800, 600]);
  assert.equal(entry.snapshot.elements.find(item => item.name === "Nested submit").frame, "main/1/1");
  const runId = randomUUID();
  const params = { steps: [fill(refOf(entry.snapshot, "Shadow field"), "do not reveal this value"),
    click(refOf(entry.snapshot, "Nested submit")), waitFor("Batch finished"), sample] };
  const acted = await client.call("run", id, params, runId);
  assert.equal(acted.diff.focus.to.name, "Nested submit");
  assert.deepEqual(acted.diff.dialogs, { from: [], to: ["Confirmation"] });
  assert.deepEqual(acted.diff.dialogEvents, [{ type: "alert", message: "Native receipt" }]);
  assert.ok(acted.diff.newText.includes("Confirm details"));
  assert.ok(acted.diff.newElements.some(element => element.name === "Confirm details"));
  assert.equal(JSON.stringify(acted).includes("do not reveal this value"), false);
  assert.deepEqual(await client.call("run", id, params, runId), acted);
  assert.equal((await client.send("run", id, { ...params, screenshot: true }, runId)).error.code, "request_id_conflict");
  assert.equal(hits(), 1);

  const oldNested = refOf(entry.snapshot, "Nested submit");
  assert.equal((await client.send("run", id, { steps: [click(oldNested)] })).error.code, "stale_ref");
  const sameName = refOf(acted.snapshot, "Same name");
  await client.call("run", id, { steps: [click(refOf(acted.snapshot, "Replace control"))] });
  assert.equal((await client.send("run", id, { steps: [click(sameName)] })).error.code, "stale_ref");
  const replaced = (await client.call("run", id, { steps: [sample] })).snapshot;
  assert.ok(!replaced.text.includes("Replacement was clicked"));
  const beforeReload = refOf(replaced, "Same name");
  await client.call("run", id, { steps: [goto(url)] });
  assert.equal((await client.send("run", id, { steps: [click(beforeReload)] })).error.code, "stale_ref");
  const reloaded = (await client.call("run", id, { steps: [sample] })).snapshot;
  const beforeChildReload = refOf(reloaded, "Nested submit");
  await client.call("run", id, { steps: [click(refOf(reloaded, "Reload child")), waitFor("Child reloaded")] });
  assert.equal((await client.send("run", id, { steps: [click(beforeChildReload)] })).error.code, "stale_ref");
  assert.equal(hits(), 1);
});

test("headless rounds confirm control overflow and keep later dialogs", chromiumTest, async t => {
  const { origin, worker } = await setup(t), client = worker(), id = randomUUID();
  await opened(client, id);
  const before = await client.call("run", id, { steps: [goto(`${origin}/control-budget`), sample] });
  assert.equal(before.snapshot.elements.length, 80);
  assert.equal(before.snapshot.truncated, false);
  const ref = refOf(before.snapshot, "Reveal overflow");
  const after = await client.call("run", id, { steps: [click(ref), waitFor("Overflow control"), sample] });
  assert.equal(after.snapshot.elements.length, 80);
  assert.equal(after.snapshot.truncated, true);
  assert.deepEqual(after.snapshot.dialogs, ["Inventory notice"]);
  assert.ok(after.snapshot.elements.every(element => element.name !== "Overflow control"));
});

for (const [name, disabled, started] of [
  ["waiting for the next step", false, /forFunction started/i],
  ["waiting for the click target to become enabled", true, /element is not enabled/],
]) {
  test(`real stdin EOF stops a batch ${name}`, chromiumTest, async t => {
    const { origin, hits, releaseGate, worker } = await setup(t), client = worker(true), peer = worker(true);
    const id = randomUUID(), peerId = randomUUID();
    await opened(client, id);
    await opened(peer, peerId);
    await peer.call("run", peerId, { steps: [goto(`${origin}/gated-click`)] });
    const healthy = peer.call("run", peerId, { steps: [waitFor("Gate opened"), sample] });
    void healthy.catch(() => {});
    const url = `${origin}/gated-click${disabled ? "?disabled" : ""}`;
    const { snapshot } = await client.call("run", id, { steps: [goto(url), sample] });
    const submit = click(refOf(snapshot, "Gated submit"));
    const params = { steps: disabled ? [submit] : [waitFor("Gate opened"), submit] };
    const runId = randomUUID();
    const reply = client.send("run", id, params, runId);
    void reply.catch(() => {});
    await eventually(() => started.test(client.logs()) && /forFunction started/i.test(peer.logs()));
    const exited = client.exit();
    // Chromium can take a few seconds to exit after the cancellation reply.
    const closedBeforeGate = await Promise.race([exited.then(() => true), delay(5000, false, { ref: false })]);
    releaseGate();
    await exited;
    assert.equal(hits(), 0);
    assert.ok(closedBeforeGate, "The worker should exit with the browser still waiting on the gate");
    const interrupted = await reply;
    assert.equal(interrupted.error?.code, "run_outcome_unknown");
    assert.ok((await healthy).snapshot.text.includes("Gate opened"));
    const replacement = worker();
    assert.deepEqual(await replacement.send("run", id, params, runId), interrupted);
    await replacement.call("open", id);
    const ready = await replacement.call("run", id, { steps: [goto(url), waitFor("Gate opened"), sample] });
    await replacement.call("run", id, { steps: [click(refOf(ready.snapshot, "Gated submit"))] });
    await eventually(() => hits() === 1);
    assert.equal((await replacement.call("handoff", id)).status, "needs_handoff");
  });
}

test("competing streams keep profiles isolated and EOF releases a persistent profile", chromiumTest, async t => {
  const { root, url, worker } = await setup(t), a = worker(), b = worker();
  const id = randomUUID(), other = randomUUID();
  const positive = { ok: true, profileId: id, status: "ok" };
  assert.deepEqual(await Promise.all([a.call("create", id), b.call("create", id)]), [positive, positive]);
  const opened = await Promise.all([a.call("open", id), b.call("open", id)]);
  assert.equal(opened.filter(receipt => receipt.ok).length, 1);
  const owner = opened[0].ok ? a : b, competitor = owner === a ? b : a;
  assert.equal(opened.find(receipt => !receipt.ok).reason, "profile_busy");
  assert.deepEqual(await owner.call("open", id), positive);
  for (const method of ["open", "close", "handoff", "delete"]) {
    assert.deepEqual(await competitor.call(method, id), { ok: false, profileId: id, reason: "profile_busy" });
  }
  assert.equal((await owner.call("delete", id)).reason, "profile_open");
  assert.equal((await competitor.send("run", id, { steps: [sample] })).error.code, "profile_busy");
  await competitor.call("create", other);
  await competitor.call("open", other);
  const ownerPage = (await owner.call("run", id, { steps: [goto(url), waitFor("Nested submit"), sample] })).snapshot;
  const oldInput = refOf(ownerPage, "Shadow field");
  const saved = await owner.call("run", id, { steps: [fill(oldInput, "profile A")] }, "stored-run");
  await owner.exit();
  assert.equal((await competitor.send("run", id, { steps: [sample] })).error.code, "profile_not_open");
  assert.deepEqual(await competitor.call("run", id, { steps: [fill(oldInput, "profile A")] }, "stored-run"), saved);
  assert.deepEqual(await competitor.call("open", id), positive);
  const otherPage = (await competitor.call("run", other, { steps: [goto(url), sample] })).snapshot;
  const reopened = (await competitor.call("run", id, { steps: [goto(url), sample] })).snapshot;
  assert.ok(reopened.text.includes("Profile has stored value"));
  assert.ok(!otherPage.text.includes("Profile has stored value"));
  assert.notEqual(refOf(reopened, "Shadow field"), oldInput);
  assert.equal((await competitor.send("run", id, { steps: [fill(oldInput, "stale")] })).error.code, "stale_ref");
  for (let i = 0; i < 2; i++) {
    const handed = await competitor.call("handoff", id);
    assert.deepEqual(handed, { ...positive, status: "needs_handoff", reason: "human_handoff" });
  }
  for (let i = 0; i < 2; i++) assert.deepEqual(await competitor.call("close", id), positive);
  for (let i = 0; i < 2; i++) assert.deepEqual(await competitor.call("delete", id), positive);
  await assert.rejects(stat(join(root, id)), { code: "ENOENT" });
  assert.ok((await stat(join(root, other))).isDirectory());
  assert.equal((await competitor.call("run", other, { steps: [sample] })).status, "ok");
  const db = new DatabaseSync(join(root, ".vela-headless.sqlite"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT count(*) AS count FROM runs WHERE profile=?").get(id).count, 0); }
  finally { db.close(); }
  assert.equal((await competitor.call("close", other)).ok, true);
  assert.equal((await competitor.call("delete", other)).ok, true);
});

test("a killed worker leaves an uncertain run and its replacement never repeats the click", chromiumTest, async t => {
  const { url, hits, worker } = await setup(t), client = worker(), id = randomUUID();
  await opened(client, id);
  const { snapshot } = await client.call("run", id, { steps: [goto(url), waitFor("Nested submit"), sample] });
  const params = { steps: [click(refOf(snapshot, "Nested submit")), waitFor("This intentionally never appears")] };
  const runId = randomUUID();
  const lost = client.send("run", id, params, runId).catch(error => error);
  await eventually(() => hits() === 1);
  await client.exit("SIGKILL");
  assert.ok((await lost) instanceof Error);
  const replacement = worker();
  assert.equal((await replacement.send("run", id, params, runId)).error.code, "run_outcome_unknown");
  await eventually(async () => (await replacement.call("open", id)).ok);
  assert.equal((await replacement.send("run", id, params, runId)).error.code, "run_outcome_unknown");
  assert.equal(hits(), 1);
  assert.equal((await replacement.call("close", id)).ok, true);
  assert.equal((await replacement.call("delete", id)).ok, true);
});

test("a crashed Chromium releases its profile while the owner stream stays open", chromiumTest, async t => {
  const { root, url, hits, worker } = await setup(t), owner = worker(), replacement = worker();
  const id = randomUUID(), other = randomUUID();
  await opened(owner, id);
  await opened(owner, other);
  const { snapshot } = await owner.call("run", id, { steps: [goto(url), waitFor("Nested submit"), sample] });
  const input = refOf(snapshot, "Shadow field");
  await owner.call("run", id, { steps: [fill(input, "saved before the crash")] });
  await owner.call("close", id);
  assert.equal((await owner.call("open", id)).ok, true);
  const restored = (await owner.call("run", id, { steps: [goto(url), waitFor("Nested submit"), sample] })).snapshot;
  const params = { steps: [click(refOf(restored, "Nested submit")), waitFor("This intentionally never appears")] };
  const runId = randomUUID();
  const inFlight = owner.send("run", id, params, runId);
  void inFlight.catch(() => {});
  await eventually(() => hits() === 1);
  const db = new DatabaseSync(join(root, ".vela-headless.sqlite"), { readOnly: true });
  let browser;
  try { browser = db.prepare("SELECT browser FROM profiles WHERE id=?").get(id).browser; }
  finally { db.close(); }
  assert.ok(Number.isSafeInteger(browser) && browser > 0);
  process.kill(browser, "SIGKILL");
  const interrupted = await inFlight;
  assert.equal(interrupted.error?.code, "run_outcome_unknown", JSON.stringify(interrupted));
  assert.equal((await owner.call("run", other, { steps: [sample] })).status, "ok");
  await eventually(async () => {
    const receipt = await replacement.call("open", id);
    if (receipt.ok) return true;
    assert.equal(receipt.reason, "profile_busy");
  }, 5000);
  assert.deepEqual(await replacement.send("run", id, params, runId), interrupted);
  const recovered = (await replacement.call("run", id, { steps: [goto(url), waitFor("Nested submit"), sample] })).snapshot;
  assert.ok(recovered.text.includes("Profile has stored value"));
  assert.notEqual(refOf(recovered, "Shadow field"), input);
  assert.equal(hits(), 1);
  assert.equal((await replacement.call("close", id)).ok, true);
  assert.equal((await replacement.call("delete", id)).ok, true);
  await assert.rejects(stat(join(root, id)), { code: "ENOENT" });
  assert.equal((await owner.call("run", other, { steps: [sample] })).status, "ok");
});

test("create and delete finish a durable filesystem transition after restart", { timeout: 15000 }, async t => {
  const { root, worker } = await setup(t), client = worker();
  const creating = randomUUID(), deleting = randomUUID();
  await client.call("create", creating);
  await client.call("create", deleting);
  await client.exit();
  const db = new DatabaseSync(join(root, ".vela-headless.sqlite"));
  try {
    const statement = db.prepare("UPDATE profiles SET state=? WHERE id=?");
    statement.run("creating", creating);
    statement.run("deleting", deleting);
  } finally { db.close(); }
  await writeFile(join(root, deleting, "remaining"), "interrupted removal");
  const next = worker();
  assert.equal((await next.call("create", creating)).ok, true);
  assert.equal((await next.call("open", deleting)).reason, "profile_missing");
  assert.equal((await next.call("create", deleting)).reason, "delete_pending");
  assert.equal((await next.call("delete", deleting)).ok, true);
  await assert.rejects(stat(join(root, deleting)), { code: "ENOENT" });
});
