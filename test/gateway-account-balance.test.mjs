import test from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/gateway/pool.mjs";
import { AccountBalancer, usedPercent } from "../src/gateway/account-balance.mjs";
import { safeSubscription } from "../src/gateway/subscription.mjs";
import { officialSub } from "./helpers/gateway-subscription-helpers.mjs";

const START = Date.parse("2026-12-24T12:00:00.000Z");
const row = (providerPercent, resetMs = START + 3600000) => ({
  label: "Current usage", providerPercent, percentMeaning: "used", providerTimestamp: new Date(resetMs).toISOString(),
});
const subscription = nativeTier => safeSubscription(officialSub(nativeTier, new Date(START).toISOString()));
function setup(used, options = {}) {
  let now = START;
  const accounts = Object.entries(used).map(([id, percent]) => ({
    id, enabled: true, status: "ready", modelStates: {}, subscription: subscription(options.plus?.includes(id) ? 4 : 2),
    quota: { usageUpdatedAt: new Date(START).toISOString(), usageRows: percent === null ? [] : [row(percent)] },
  }));
  const pool = new AccountPool({ list: () => accounts, invalidate() {} }, {
    now: () => now, balanceAccounts: true, refreshUsage: options.refreshUsage ?? null, ...options.pool,
  });
  return { pool, accounts, advance: ms => { now += ms; } };
}
const turn = (pool, sessionId, model = "gemini-neon", extra = {}) =>
  pool.run({ owner: "o", sessionId, model, ...extra }, async id => id).then(r => r.accountId);

test("usage takes the tightest window and ignores windows that already reset", () => {
  assert.equal(usedPercent({ quota: { usageRows: [row(20), row(90)] } }, START), 90);
  assert.equal(usedPercent({ quota: { usageRows: [row(20), row(90, START - 1)] } }, START), 20);
  assert.equal(usedPercent({ quota: { usageRows: [] } }, START), null);
});

test("new conversations start on the least-used account", async () => {
  const { pool } = setup({ a: 76, b: 18, c: 40 });
  assert.equal(await turn(pool, "s1"), "b");
});

test("a long conversation stays put within the gap, then moves and levels the pool", async () => {
  const { pool } = setup({ a: 20, b: 20, c: 20, d: 20 });
  const used = [];
  for (let i = 0; i < 80; i++) used.push(await turn(pool, "long"));
  assert.equal(new Set(used.slice(0, 10)).size, 1);
  const moves = used.filter((id, i) => i && id !== used[i - 1]).length;
  assert.ok(moves >= 3 && moves <= 10, `moves=${moves}`);
  const counts = ["a", "b", "c", "d"].map(id => used.filter(x => x === id).length);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 10, counts.join());
  assert.equal(pool.failovers.length, 0, "balancing moves are not failovers");
});

test("a pinned continuation account is released once it is far ahead, also through reserved slots", async () => {
  const { pool } = setup({ a: 60, b: 20 });
  assert.equal(await turn(pool, "s", "gemini-neon", { preferredAccountId: "a" }), "b");
  const slot = pool.reserveSlot("gemini-neon", { preferredAccountId: "a" });
  assert.equal(slot.accountId, "b"); slot.release();
  const close = setup({ a: 25, b: 20 }).pool;
  assert.equal(await turn(close, "s", "gemini-neon", { preferredAccountId: "a" }), "a");
});

test("balancing respects tier conservation and leaves media routes alone", async () => {
  const { pool } = setup({ plus: 60, a: 10, b: 10 }, { plus: ["plus"] });
  assert.equal(await turn(pool, "h", "gemini-helium"), "plus");
  assert.equal(await turn(pool, "h", "gemini-helium"), "plus");
  const media = setup({ a: 90, b: 5 }).pool;
  assert.equal(await turn(media, "m", "gemini-neon", { preferredAccountId: "a", preferTierOrder: "high_first" }), "a");
});

test("concurrent conversations spread out and unknown usage does not attract everything", async () => {
  const { pool } = setup({ a: 20, b: 20, c: 20 });
  const slots = [1, 2, 3].map(() => pool.reserveSlot("gemini-neon"));
  assert.equal(new Set(slots.map(s => s.accountId)).size, 3);
  const unknown = setup({ a: 30, b: null, c: 10 }).pool;
  assert.equal(await turn(unknown, "u"), "c");
});

test("usage refresh is throttled, non-blocking, tolerant of failures and resets the estimate", async () => {
  const calls = [];
  const { pool, accounts, advance } = setup({ a: 20 }, { refreshUsage: async id => { calls.push(id); throw new Error("offline"); } });
  await turn(pool, "s"); await turn(pool, "s");
  assert.deepEqual(calls, []);
  advance(180001);
  await turn(pool, "s"); await turn(pool, "s");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["a"]);
  const balancer = new AccountBalancer({ now: () => START });
  balancer.recordTurn(accounts[0], "gemini-neon");
  assert.equal(balancer.scores(accounts).get("a"), 21);
  accounts[0].quota = { usageUpdatedAt: new Date(START + 1000).toISOString(), usageRows: [row(22)] };
  assert.equal(balancer.scores(accounts).get("a"), 22);
});

test("balancing is off by default and keeps the sticky account", async () => {
  const { pool } = setup({ a: 95, b: 0 }, { pool: { balanceAccounts: false } });
  assert.equal(await turn(pool, "s"), "a");
  assert.equal(await turn(pool, "s"), "a");
});
