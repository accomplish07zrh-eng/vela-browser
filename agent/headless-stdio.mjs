#!/usr/bin/env node
import { on } from "node:events";
import { createInterface } from "node:readline";
import { HeadlessWorker, protocolError } from "./headless-worker.mjs";

const worker = new HeadlessWorker();
const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
let shutdown;
let writable = true;

function stop() {
  if (shutdown) return;
  shutdown = worker.shutdown();
  void shutdown.catch(() => {});
  input.close();
  process.stdin.destroy();
}

function disconnected(error) {
  if (!["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED"].includes(error.code)) process.exitCode = 1;
  writable = false;
  stop();
}

process.stdout.on("error", disconnected);
process.stdin.on("error", disconnected);
process.stdin.once("end", stop);
process.stdin.once("close", stop);
input.on("error", disconnected);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, stop);

try {
  // Keep reading stdin while a batch runs so queued lines cannot hide EOF.
  for await (const [line] of on(input, "line", { close: ["close"] })) {
    if (shutdown) break;
    let id = null, response;
    try {
      let request;
      try { request = JSON.parse(line); }
      catch { throw Object.assign(new Error("Invalid JSON"), { code: "invalid_json" }); }
      if (!request || !(typeof request.id === "string" || Number.isSafeInteger(request.id))) {
        throw Object.assign(new Error("Expected a string or integer request id"), { code: "invalid_request" });
      }
      id = request.id;
      const result = await worker.request(request.method, request.params, id);
      response = { id, result };
    } catch (error) {
      response = { id, error: protocolError(error) };
    }
    if (!writable) break;
    try {
      await new Promise((resolve, reject) => process.stdout.write(`${JSON.stringify(response)}\n`, error => error ? reject(error) : resolve()));
    } catch (error) {
      disconnected(error);
      break;
    }
  }
} catch (error) {
  disconnected(error);
} finally {
  stop();
  try { await shutdown; }
  catch (error) {
    process.stderr.write(`${JSON.stringify({ error: protocolError(error) })}\n`);
    process.exitCode = 1;
  }
}
