import test from "node:test";
import assert from "node:assert/strict";
import { AccountPool } from "../src/gateway/pool.mjs";
import { AccountBalancer, parseBalanceAccountsEnv, usedPercent } from "../src/gateway/account-balance.mjs";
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

test("a long conversation stays on its account however far ahead it gets", async () => {
  const { pool } = setup({ a: 20, b: 20, c: 20, d: 20 });
  const used = [];
  for (let i = 0; i < 80; i++) used.push(await turn(pool, "long"));
  assert.equal(new Set(used).size, 1);
  assert.notEqual(await turn(pool, "next"), used[0], "a new conversation avoids the busier account");
  const ahead = setup({ a: 99, b: 0 }).pool;
  assert.equal(await turn(ahead, "s", "gemini-neon", { preferredAccountId: "a" }), "a");
});

test("a pinned account is released once its quota is used up, also through reserved slots", async () => {
  const { pool, accounts } = setup({ a: 60, b: 70 });
  assert.equal(await turn(pool, "s"), "a");
  accounts[0].quota.usageRows = [row(100)];
  const slot = pool.reserveSlot("gemini-neon", { preferredAccountId: "a" });
  assert.equal(slot.accountId, "b"); slot.release();
  assert.equal(await turn(pool, "s"), "b");
  assert.equal(await turn(pool, "s"), "b");
  assert.equal(pool.failovers.length, 0, "a planned move is not a failover");
  const full = setup({ a: 100, b: 100 }).pool;
  assert.equal(await turn(full, "s", "gemini-neon", { preferredAccountId: "a" }), "a");
});

test("a used-up account is not picked just because the others are busy", async () => {
  const { pool } = setup({ a: 100, b: 98 });
  const slot = pool.reserveSlot("gemini-neon");
  assert.equal(slot.accountId, "b");
  assert.equal(await turn(pool, "s"), "b"); slot.release();
});

test("balancing respects tier conservation and leaves media routes alone", async () => {
  const { pool } = setup({ plus: 60, a: 10, b: 10 }, { plus: ["plus"] });
  assert.equal(await turn(pool, "h", "gemini-helium"), "plus");
  assert.equal(await turn(pool, "h", "gemini-helium"), "plus");
  const media = setup({ a: 90, b: 5 }).pool;
  assert.equal(await turn(media, "m", "gemini-neon", { preferredAccountId: "a", preferTierOrder: "high_first" }), "a");
});

test("a used-up preferred tier does not hide another tier that still has quota", async () => {
  // gemini-helium prefers the lowest tier; three spent Plus accounts must not eat every attempt.
  const spent = setup({ p1: 100, p2: 100, p3: 100, a: 5 }, { plus: ["p1", "p2", "p3"] }).pool;
  const slot = spent.reserveSlot("gemini-helium");
  assert.equal(slot.accountId, "a"); slot.release();
  assert.equal(await turn(spent, "h", "gemini-helium"), "a");
  const { pool, accounts } = setup({ plus: 60, a: 10 }, { plus: ["plus"] });
  assert.equal(await turn(pool, "s", "gemini-helium"), "plus");
  accounts[0].quota.usageRows = [row(100)];
  assert.equal(await turn(pool, "s", "gemini-helium"), "a");
  assert.equal(pool.failovers.length, 0);
});

test("a used-up account is still refreshed, so a row without a reset time cannot bench it for good", async () => {
  const calls = [];
  const { pool, accounts, advance } = setup({ a: 100, b: 10 }, { refreshUsage: async id => { calls.push(id); } });
  accounts[0].quota.usageRows = [{ ...row(100), providerTimestamp: null }];
  advance(180001);
  assert.equal(await turn(pool, "s"), "b");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(id => id === "a"), ["a"]);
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

test("the server balances unless GATEWAY_BALANCE_ACCOUNTS is 0", () => {
  assert.equal(parseBalanceAccountsEnv(undefined), true);
  assert.equal(parseBalanceAccountsEnv("1"), true);
  assert.equal(parseBalanceAccountsEnv("0"), false);
  for (const bad of ["", "true", "2"]) assert.throws(() => parseBalanceAccountsEnv(bad), { code: "INVALID_BALANCE_ACCOUNTS" });
});

test("a pool not asked to balance keeps the sticky account", async () => {
  const { pool } = setup({ a: 95, b: 0 }, { pool: { balanceAccounts: false } });
  assert.equal(await turn(pool, "s"), "a");
  assert.equal(await turn(pool, "s"), "a");
});
