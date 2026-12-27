import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../src/gateway/state.mjs";
import { createGateway } from "../src/gateway/app.mjs";
import { RequestLogStore, REQUEST_LOG_FILE } from "../src/gateway/request-log.mjs";
import { fixture } from "./gateway-fixture.mjs";

function tempDirectory(t) {
  const directory = fs.mkdtempSync(
    path.join(process.env.PI_SCRATCH_DIR || fs.realpathSync(os.tmpdir()), "gateway-request-log-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const entry = (id, at, extra = {}) => ({
  id,
  at,
  path: "/v1/chat/completions",
  model: "gemini-neon",
  accountId: "acc-0",
  status: 200,
  durationMs: 12,
  errorCode: null,
  providerAttempts: 1,
  providerFailures: [],
  ...extra,
});

test("request log appends survive a new store instance and load newest-first", (t) => {
  const directory = tempDirectory(t);
  const writer = new RequestLogStore({ directory });
  assert.equal(writer.append(entry("req_a", 3000)), true);
  assert.equal(writer.append(entry("req_b", 1000, { status: 502, errorCode: "NATIVE_STREAM_RESET" })), true);
  assert.equal(writer.append(entry("req_c", 2000)), true);
  writer.close();

  const reader = new RequestLogStore({ directory });
  assert.deepEqual(reader.loadRecent(2).map((e) => e.id), ["req_a", "req_c"]);
  const all = reader.loadRecent();
  assert.deepEqual(all.map((e) => e.id), ["req_a", "req_c", "req_b"]);
  assert.equal(all[2].errorCode, "NATIVE_STREAM_RESET");
});

test("request log skips corrupt lines and dedupes by id keeping the newest", (t) => {
  const directory = tempDirectory(t);
  const writer = new RequestLogStore({ directory });
  writer.append(entry("req_dup", 1000));
  writer.close();
  fs.appendFileSync(path.join(directory, REQUEST_LOG_FILE), "not json\n{\"id\":\"req_torn\"");
  const second = new RequestLogStore({ directory });
  second.append(entry("req_dup", 5000, { status: 504, errorCode: "NATIVE_TURN_TIMEOUT" }));
  second.close();

  const loaded = new RequestLogStore({ directory }).loadRecent();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].status, 504);
});

test("request log rotates by size, bounds generations, and keeps recent entries loadable", (t) => {
  const directory = tempDirectory(t);
  const writer = new RequestLogStore({ directory, maxBytes: 240, backupGenerations: 2 });
  for (let i = 0; i < 40; i++) writer.append(entry(`req_${i}`, 1000 + i));
  writer.close();

  const files = fs.readdirSync(directory).filter((name) => name.startsWith(REQUEST_LOG_FILE)).sort();
  assert.deepEqual(files, [REQUEST_LOG_FILE, `${REQUEST_LOG_FILE}.1`, `${REQUEST_LOG_FILE}.2`]);
  for (const name of files) assert.ok(fs.statSync(path.join(directory, name)).size <= 240 + 200, name);

  const loaded = new RequestLogStore({ directory, maxBytes: 240, backupGenerations: 2 }).loadRecent();
  assert.equal(loaded[0].id, "req_39");
  assert.ok(!loaded.some((e) => e.id === "req_0"));
});

test("request log append failures are swallowed and never throw", (t) => {
  const directory = tempDirectory(t);
  const blocker = path.join(directory, "blocker");
  fs.writeFileSync(blocker, "x");
  const store = new RequestLogStore({ directory: path.join(blocker, "sub") });
  assert.equal(store.append(entry("req_x", 1)), false);
  assert.deepEqual(store.loadRecent(), []);
});

test("gateway seeds overview requests from the persisted log while metrics stay process-scoped", async (t) => {
  const directory = tempDirectory(t);
  const seeded = new RequestLogStore({ directory });
  seeded.append(entry("req_seeded", 1798000000000, { status: 502, errorCode: "NATIVE_STREAM_RESET", durationMs: 1106 }));
  seeded.close();

  const store = new StateStore({ directory, adminPassword: "" });
  const app = createGateway({ store, accounts: { close() {}, list: () => [] }, provider: {} });
  t.after(() => app.close());
  const overview = app.overview();
  assert.deepEqual(overview.requests.map((r) => r.id), ["req_seeded"]);
  assert.equal(overview.requests[0].errorCode, "NATIVE_STREAM_RESET");
  assert.equal(overview.metrics.requests, 0);
  assert.equal(overview.metrics.errors, 0);
  // Latency follows the same process scope as the counters above.
  assert.equal(overview.metrics.p50Ms, null);
  assert.equal(overview.metrics.p95Ms, null);
});

test("a completed chat request is appended to the persisted request log", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const response = await f.api("/v1/chat/completions", {
    method: "POST",
    body: { model: "gemini-neon", messages: [{ role: "user", content: "hello" }] },
  });
  assert.equal(response.status, 200);
  await response.text();

  const overviewRow = f.app.overview().requests[0];
  assert.ok(overviewRow?.id);
  assert.equal(f.app.overview().metrics.p50Ms, overviewRow.durationMs);
  const loaded = new RequestLogStore({ directory: f.store.directory }).loadRecent();
  assert.deepEqual(loaded.map((e) => e.id), [overviewRow.id]);
  assert.equal(loaded[0].status, 200);
  assert.equal(loaded[0].model, "gemini-neon");
});
