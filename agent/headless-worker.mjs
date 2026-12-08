import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { HeadlessPage, stepFields, validateRound } from "./headless-page.mjs";
import { PageRefs } from "./semantic-observation.mjs";

const methods = new Set(["create", "open", "run", "handoff", "close", "delete"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const launchTimeout = 20000;
const linux = process.platform === "linux";

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function uncertainRun(message) {
  const recovery = "Actions already sent may have taken effect. Inspect the page before retrying with a new id.";
  return Object.assign(new Error(`${message} ${recovery}`), { code: "run_outcome_unknown" });
}

export function protocolError(error) {
  return { code: typeof error?.code === "string" ? error.code : "operation_failed",
    message: String(error?.message ?? error).split(/\r?\n/, 1)[0].slice(0, 400) };
}

function validate(method, params) {
  if (!methods.has(method)) fail("unknown_method", "Unknown headless method");
  if (!params || typeof params.profileId !== "string" || !uuid.test(params.profileId)) fail("invalid_params", "profileId must be a UUID");
  const allowed = method === "run" ? ["profileId", "steps", "screenshot"] : ["profileId"];
  if (Object.keys(params).some(key => !allowed.includes(key))) fail("invalid_params", `Unexpected parameter for ${method}`);
  if (method === "run") validateRound(params);
}

function readOptional(path, reader = readFileSync) {
  try { return reader(path, "utf8"); }
  catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
}

const boot = linux ? readOptional("/proc/sys/kernel/random/boot_id")?.trim() : undefined;

function processState(pid) {
  if (!pid) return { live: false };
  if (linux) {
    const stat = readOptional(`/proc/${pid}/stat`);
    if (!stat) return { live: false };
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { live: !["Z", "X"].includes(fields[0]), key: `${boot}:${fields[19]}` };
  }
  try { process.kill(pid, 0); return { live: true }; }
  catch (error) {
    if (error.code === "ESRCH") return { live: false };
    if (error.code === "EPERM") return { live: true };
    throw error;
  }
}

function live(pid, key) {
  const state = processState(pid);
  return state.live && (!key || state.key === key);
}

async function stopped(pid, key) {
  const end = Date.now() + 3000;
  while (live(pid, key)) {
    if (Date.now() >= end) return false;
    await delay(40);
  }
  return true;
}

function serviceCgroup() {
  if (!linux || !/^[0-9a-f]{32}$/i.test(process.env.INVOCATION_ID ?? "")) return null;
  const path = readOptional("/proc/self/cgroup")?.split("\n").find(line => line.startsWith("0::/"))?.slice(3);
  // The accepted socket instance has a cgroup of its own. A shell may share its cgroup.
  return /\/[^/]+@[^/]+\.service$/.test(path ?? "") ? path : null;
}

function launchMayStillRun(row) {
  if (row.cgroup && row.worker_key?.startsWith(`${boot}:`)) {
    const events = readOptional(join("/sys/fs/cgroup", row.cgroup, "cgroup.events"));
    return Boolean(events && !/^populated 0$/m.test(events));
  }
  return Boolean(row.launch_until && (!row.worker_key || row.worker_key.startsWith(`${boot}:`)) && Date.now() < row.launch_until);
}

function linuxSingletonIsLive(path) {
  if (!linux) return false;
  const lock = readOptional(join(path, "SingletonLock"), readlinkSync);
  const match = /^(.*)-(\d+)$/.exec(lock ?? "");
  if (!match || match[1] !== hostname() || !live(Number(match[2]))) return false;
  const args = readOptional(`/proc/${match[2]}/cmdline`)?.split("\0");
  return Boolean(args?.includes(`--user-data-dir=${path}`));
}

export class HeadlessWorker {
  constructor({ root = process.env.VELA_PROFILE_ROOT || join(homedir(), ".local", "share", "vela-headless"), executablePath = process.env.VELA_CHROMIUM_EXECUTABLE } = {}) {
    this.root = resolve(root);
    this.executablePath = executablePath;
    this.owner = randomUUID();
    this.workerKey = processState(process.pid).key ?? null;
    this.cgroup = serviceCgroup();
    this.sessions = new Map();
    this.lanes = new Map();
    this.stopController = new AbortController();
  }

  store() {
    if (this.db) return this.db;
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.root = realpathSync(this.root);
    const db = new DatabaseSync(join(this.root, ".vela-headless.sqlite"));
    try {
      db.exec(`PRAGMA busy_timeout=5000;
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, owner TEXT, pid INTEGER, browser INTEGER);
        CREATE TABLE IF NOT EXISTS sequence (name TEXT PRIMARY KEY, last INTEGER NOT NULL);
        INSERT OR IGNORE INTO sequence VALUES ('ref', 0);
        CREATE TABLE IF NOT EXISTS runs (
          profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
          request TEXT NOT NULL, fingerprint TEXT NOT NULL, owner TEXT NOT NULL, reply TEXT,
          PRIMARY KEY (profile, request)
        );`);
      const existing = new Set(db.prepare("PRAGMA table_info(profiles)").all().map(row => row.name));
      for (const [name, type] of Object.entries({ state: "TEXT NOT NULL DEFAULT 'ready'", worker_key: "TEXT", browser_key: "TEXT",
        launch_until: "INTEGER", cgroup: "TEXT" })) {
        if (!existing.has(name)) db.exec(`ALTER TABLE profiles ADD COLUMN ${name} ${type}`);
      }
      db.exec("COMMIT");
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  transaction(fn) {
    const db = this.store();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  reserveRefs(count) {
    if (count === 0) return 0;
    return this.store().prepare("UPDATE sequence SET last=last+? WHERE name='ref' RETURNING last").get(count).last - count + 1;
  }

  request(method, params, requestId) {
    validate(method, params);
    if (this.stopController.signal.aborted) fail("worker_closing", "Stream is closing");
    const id = params.profileId.toLowerCase();
    return this.inLane(id, async () => {
      if (this.stopController.signal.aborted) fail("worker_closing", "Stream is closing");
      const result = await this.perform(method, id, params, requestId);
      return { ok: true, profileId: params.profileId, ...result };
    });
  }

  inLane(id, operation) {
    const run = (this.lanes.get(id) || Promise.resolve()).then(operation);
    const lane = run.catch(() => {});
    this.lanes.set(id, lane);
    void lane.then(() => { if (this.lanes.get(id) === lane) this.lanes.delete(id); });
    return run;
  }

  record(db, id) { return db.prepare("SELECT * FROM profiles WHERE id=?").get(id); }

  directory(id) {
    const path = resolve(this.root, id);
    if (relative(this.root, path) !== id) fail("unsafe_directory", "Profile path is outside the managed root");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path)) {
      fail("unsafe_directory", "Profile path is not an owned directory");
    }
    return { path, exists: Boolean(stat) };
  }

  busy(row, path) {
    if (row?.owner) {
      if (row.owner !== this.owner && live(row.pid, row.worker_key)) return true;
      if (live(row.browser, row.browser_key) || (!row.browser && launchMayStillRun(row))) return true;
    }
    return linuxSingletonIsLive(path);
  }

  async perform(method, id, params, requestId) {
    if (method === "create") return this.create(id);
    if (method === "open") return await this.open(id);
    if (method === "run") return await this.run(id, params, requestId);
    if (method === "delete") return this.delete(id);
    const closed = await this.closeProfile(id);
    return method === "handoff" && closed.ok !== false ? { status: "needs_handoff", reason: "human_handoff" } : closed;
  }

  create(id) {
    const blocked = this.transaction(db => {
      const row = this.record(db, id);
      if (row) return row.state === "deleting" ? "delete_pending" : null;
      if (this.directory(id).exists) return "directory_not_owned";
      db.prepare("INSERT INTO profiles(id, state) VALUES (?, 'creating')").run(id);
      return null;
    });
    if (blocked) return { ok: false, reason: blocked };
    return this.transaction(db => {
      const row = this.record(db, id), dir = this.directory(id);
      if (!row || row.state === "deleting") return { ok: false, reason: "delete_pending" };
      if (row.state === "creating") {
        // The durable intent owns this path even if the process dies between mkdir and commit.
        if (!dir.exists) mkdirSync(dir.path, { mode: 0o700 });
        db.prepare("UPDATE profiles SET state='ready' WHERE id=?").run(id);
      } else if (!dir.exists) return { ok: false, reason: "profile_directory_missing" };
      return { status: "ok" };
    });
  }

  delete(id) {
    const blocked = this.transaction(db => {
      const row = this.record(db, id), dir = this.directory(id);
      if (!row) return dir.exists ? "directory_not_owned" : null;
      if (this.sessions.has(id)) return "profile_open";
      if (this.busy(row, dir.path)) return "profile_busy";
      db.prepare("UPDATE profiles SET state='deleting' WHERE id=?").run(id);
      return null;
    });
    if (blocked) return { ok: false, reason: blocked };
    return this.transaction(db => {
      const row = this.record(db, id), dir = this.directory(id);
      if (!row) return dir.exists ? { ok: false, reason: "directory_not_owned" } : { status: "ok" };
      if (row.state !== "deleting") return { ok: false, reason: "profile_changed" };
      if (dir.exists) rmSync(dir.path, { recursive: true, maxRetries: 3, retryDelay: 50 });
      if (this.directory(id).exists) return { ok: false, reason: "delete_unconfirmed" };
      db.prepare("DELETE FROM profiles WHERE id=?").run(id);
      return { status: "ok" };
    });
  }

  async open(id) {
    const existing = this.sessions.get(id);
    if (existing?.page && existing.context.browser()?.isConnected() && !existing.page.page.isClosed()) return { status: "ok" };
    if (existing) {
      const receipt = await this.closeProfile(id);
      if (receipt.ok === false) return receipt;
    }
    const claim = this.transaction(db => {
      const row = this.record(db, id), dir = this.directory(id);
      if (!row || row.state !== "ready" || !dir.exists) return { reason: "profile_missing" };
      if (this.busy(row, dir.path)) return { reason: "profile_busy" };
      db.prepare(`UPDATE profiles SET owner=?, pid=?, worker_key=?, browser=NULL, browser_key=NULL, launch_until=?, cgroup=? WHERE id=?`)
        .run(this.owner, process.pid, this.workerKey, Date.now() + launchTimeout + 3000, this.cgroup, id);
      return { path: dir.path };
    });
    if (claim.reason) return { ok: false, reason: claim.reason };
    let context;
    try {
      context = await chromium.launchPersistentContext(claim.path, {
        executablePath: this.executablePath, headless: true, chromiumSandbox: true, viewport: { width: 800, height: 600 },
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, timeout: launchTimeout,
      });
      const session = { context };
      this.sessions.set(id, session);
      const browser = context.browser();
      const cdp = await browser.newBrowserCDPSession();
      try {
        const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
        const pid = processInfo.find(info => info.type === "browser")?.id;
        if (!Number.isSafeInteger(pid) || pid <= 0) fail("open_unconfirmed", "Chromium process could not be verified");
        const state = processState(pid);
        if (!state.live) fail("open_unconfirmed", "Chromium stopped during launch");
        session.browserPid = pid;
        session.browserKey = state.key ?? null;
        this.store().prepare("UPDATE profiles SET browser=?, browser_key=?, launch_until=NULL WHERE id=? AND owner=?")
          .run(pid, session.browserKey, id, this.owner);
      } finally {
        await cdp.detach().catch(() => {});
      }
      const page = context.pages()[0] || await context.newPage();
      session.page = new HeadlessPage(page, new PageRefs(page, count => this.reserveRefs(count)));
      if (!browser.isConnected()) fail("open_unconfirmed", "Chromium disconnected during launch");
      browser.once("disconnected", () => {
        if (this.stopController.signal.aborted) return;
        // Let an active run record its reply before another stream can claim or delete this profile.
        void this.inLane(id, async () => {
          if (this.sessions.get(id) !== session) return;
          const receipt = await this.closeProfile(id);
          if (receipt.ok === false) fail(receipt.reason, "Chromium shutdown could not be confirmed");
        }).catch(error => process.stderr.write(`${JSON.stringify({ profileId: id, error: protocolError(error) })}\n`));
      });
      return { status: "ok" };
    } catch (error) {
      if (context) await this.closeProfile(id);
      else this.release(id);
      throw error;
    }
  }

  release(id) {
    this.store().prepare(`UPDATE profiles SET owner=NULL, pid=NULL, worker_key=NULL, browser=NULL,
      browser_key=NULL, launch_until=NULL, cgroup=NULL WHERE id=? AND owner=?`).run(id, this.owner);
  }

  async closeProfile(id) {
    const session = this.sessions.get(id);
    if (session) {
      const browser = session.context.browser();
      try {
        await (session.interruptedClose ?? session.context.close());
      } catch (error) {
        if (!session.browserPid || browser.isConnected()) throw error;
      }
      if (browser.isConnected() || !await stopped(session.browserPid, session.browserKey)) {
        return { ok: false, reason: "close_unconfirmed" };
      }
      this.release(id);
      this.sessions.delete(id);
      return { status: "ok" };
    }
    return this.transaction(db => {
      const row = this.record(db, id), dir = this.directory(id);
      if (!row) return dir.exists ? { ok: false, reason: "directory_not_owned" } : { status: "ok" };
      if (this.busy(row, dir.path)) return { ok: false, reason: "profile_busy" };
      db.prepare(`UPDATE profiles SET owner=NULL, pid=NULL, worker_key=NULL, browser=NULL, browser_key=NULL,
        launch_until=NULL, cgroup=NULL WHERE id=?`).run(id);
      return { status: "ok" };
    });
  }

  async run(id, params, requestId) {
    const request = JSON.stringify(requestId);
    if (request === undefined) fail("invalid_request", "run requires a request id");
    const steps = params.steps.map(step => [step.action, ...stepFields[step.action].map(key => step[key])]);
    const fingerprint = createHash("sha256").update(JSON.stringify([steps, params.screenshot === true])).digest("hex");
    const session = this.sessions.get(id);
    const previous = this.transaction(db => {
      const row = this.record(db, id);
      const entry = db.prepare("SELECT fingerprint, owner, reply FROM runs WHERE profile=? AND request=?").get(id, request);
      if (entry) {
        if (entry.fingerprint !== fingerprint) fail("request_id_conflict", "This run id was used with different steps or screenshot setting");
        if (entry.reply) return JSON.parse(entry.reply);
        if (entry.owner !== this.owner && row?.owner === entry.owner && live(row.pid, row.worker_key)) {
          fail("run_in_progress", "This run is still being handled by another stream");
        }
        fail("run_outcome_unknown", "The previous run did not record an outcome. Inspect the page before retrying the action with a new id.");
      }
      if (!session?.page || !session.context.browser()?.isConnected() || session.page.page.isClosed()) {
        if (this.busy(row, this.directory(id).path) && row?.owner !== this.owner) fail("profile_busy", "Profile is owned by another stream");
        fail("profile_not_open", "Open the profile on this stream before running steps");
      }
      db.prepare("INSERT INTO runs (profile, request, fingerprint, owner) VALUES (?, ?, ?, ?)").run(id, request, fingerprint, this.owner);
    });
    let reply = previous;
    if (!reply) {
      const { signal } = this.stopController;
      const interrupt = () => {
        // Closing the context cancels Playwright operations that are already waiting in the browser.
        session.interruptedClose = session.context.close({ reason: signal.reason.message });
        void session.interruptedClose.catch(() => {});
      };
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        const result = await session.page.run(params, undefined, signal);
        signal.throwIfAborted();
        reply = { result };
      } catch (error) {
        if (signal.aborted) error = signal.reason;
        else if (!session.context.browser().isConnected()) error = uncertainRun("Chromium closed before the run finished.");
        reply = { error: protocolError(error) };
      } finally {
        signal.removeEventListener("abort", interrupt);
      }
      this.store().prepare("UPDATE runs SET reply=? WHERE profile=? AND request=?").run(JSON.stringify(reply), id, request);
    }
    if (reply.error) fail(reply.error.code, reply.error.message);
    return reply.result;
  }

  shutdown() {
    if (this.closing) return this.closing;
    this.stopController.abort(uncertainRun("Stream closed before the run finished."));
    this.closing = (async () => {
      await Promise.all([...this.lanes.values()]);
      try {
        const closed = await Promise.allSettled([...this.sessions.keys()].map(async id => {
          const receipt = await this.closeProfile(id);
          if (receipt.ok === false) fail(receipt.reason, "Chromium shutdown could not be confirmed");
        }));
        const failed = closed.find(result => result.status === "rejected");
        if (failed) throw failed.reason;
      } finally {
        this.db?.close();
      }
    })();
    return this.closing;
  }
}
