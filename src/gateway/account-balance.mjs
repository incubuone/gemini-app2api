// Optional usage-aware balancing between accounts of the same tier.
//
// A conversation normally stays on one account so its upstream continuation can be
// reused, which concentrates a long agent run on a single account. With balancing on,
// new conversations start on the least-used account and a running conversation moves
// only once its account is clearly ahead, because every move replays the full history.
export const BALANCE_GAP_PERCENT = 10;
export const BALANCE_REFRESH_MS = 180000;
const IN_FLIGHT_PERCENT = 3;
const HEAVY_MODELS = new Set(["gemini-neon", "gemini-carbon"]);
const turnPercent = model => HEAVY_MODELS.has(model) ? 1 : 0.3;

/** Highest used percentage across the reported windows; a window past its reset counts as 0. */
export function usedPercent(account, now) {
  let used = null;
  for (const row of account?.quota?.usageRows ?? []) {
    if (row?.percentMeaning !== "used" || !Number.isFinite(row.providerPercent)) continue;
    const resetAt = Date.parse(row.providerTimestamp ?? "");
    const value = Number.isFinite(resetAt) && resetAt <= now ? 0 : row.providerPercent;
    used = used === null ? value : Math.max(used, value);
  }
  return used;
}

export class AccountBalancer {
  #turns = new Map();
  #cursor = 0;
  constructor({ now = Date.now, refreshUsage = null, gapPercent = BALANCE_GAP_PERCENT, refreshMs = BALANCE_REFRESH_MS } = {}) {
    this.now = now;
    this.refreshUsage = refreshUsage;
    this.gapPercent = gapPercent;
    this.refreshMs = refreshMs;
  }
  #entry(account) {
    const usageAt = account.quota?.usageUpdatedAt ?? null;
    let entry = this.#turns.get(account.id);
    if (!entry) this.#turns.set(account.id, entry = { percent: 0, usageAt, attemptAt: 0 });
    // A newer snapshot already includes the turns estimated since the previous one.
    if (entry.usageAt !== usageAt) { entry.usageAt = usageAt; entry.percent = 0; }
    return entry;
  }
  /** Map of account id to estimated used percentage. Unknown usage takes the known average. */
  scores(accounts) {
    const now = this.now(), used = accounts.map(account => usedPercent(account, now));
    const known = used.filter(value => value !== null);
    const fallback = known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : 0;
    return new Map(accounts.map((account, i) => [account.id, (used[i] ?? fallback) + this.#entry(account).percent]));
  }
  shouldMove(pinned, peers) {
    if (!peers.some(account => account.id !== pinned.id)) return false;
    const scores = this.scores(peers.includes(pinned) ? peers : [pinned, ...peers]);
    const lowest = Math.min(...peers.map(account => scores.get(account.id)));
    return scores.get(pinned.id) - lowest >= this.gapPercent;
  }
  pick(candidates, inFlight) {
    const scores = this.scores(candidates);
    const load = account => scores.get(account.id) + inFlight(account.id) * IN_FLIGHT_PERCENT;
    const lowest = Math.min(...candidates.map(load));
    const ties = candidates.filter(account => load(account) - lowest < 1e-9);
    return ties[this.#cursor++ % ties.length];
  }
  /** Count a dispatched turn and refresh the snapshot when it is stale. Never throws or blocks. */
  recordTurn(account, model) {
    const entry = this.#entry(account), now = this.now();
    entry.percent += turnPercent(model);
    const usageMs = Date.parse(entry.usageAt ?? "") || 0;
    if (!this.refreshUsage || now - Math.max(usageMs, entry.attemptAt) < this.refreshMs) return;
    entry.attemptAt = now;
    Promise.resolve().then(() => this.refreshUsage(account.id)).catch(() => {});
  }
  forget(id) { this.#turns.delete(id); }
}
