import test from "node:test";
import assert from "node:assert/strict";
import { TOOL_LIMITS } from "../native-wire/consumer-tool-codec.mjs";
import { buildToolInstruction, compileToolPolicy, createToolCallSplitter } from "../src/tool-protocol.mjs";
import { safeNativeEvidence } from "../src/gateway/native-evidence.mjs";
import { planRetry, DEFAULT_STREAM_RESET_BACKOFF_MS } from "../src/gateway/pool.mjs";

const tools = [{ type: "function", function: { name: "run", parameters: { type: "object", properties: { n: { type: "number" } } } } }];
const policy = compileToolPolicy(tools);
const fence = n => `\`\`\`tool_call\n{"name":"run","arguments":{"n":${n}}}\n\`\`\`\n`;

test("calls beyond the per-reply limit are dropped and the accepted ones are kept", () => {
  for (const step of [1, 13, 1e6]) {
    const source = Array.from({ length: TOOL_LIMITS.calls + 3 }, (_, i) => fence(i)).join("") + "trailing text\n";
    const splitter = createToolCallSplitter({ policy });
    const events = [];
    for (let i = 0; i < source.length; i += step) events.push(...splitter.push(source.slice(i, i + step)));
    events.push(...splitter.flush());
    const calls = events.filter(e => e.type === "call");
    assert.equal(calls.length, TOOL_LIMITS.calls);
    assert.deepEqual(JSON.parse(calls.at(-1).call.function.arguments), { n: TOOL_LIMITS.calls - 1 });
    assert.equal(splitter.callLimitReached, true);
    assert.equal(splitter.suppressed, true);
    assert.equal(events.some(e => e.type === "content" && e.text.includes("trailing")), false);
  }
});

test("exactly the limit is not reported as truncated", () => {
  const splitter = createToolCallSplitter({ policy });
  const source = Array.from({ length: TOOL_LIMITS.calls }, (_, i) => fence(i)).join("");
  const events = [...splitter.push(source), ...splitter.flush()];
  assert.equal(events.filter(e => e.type === "call").length, TOOL_LIMITS.calls);
  assert.equal(splitter.callLimitReached, false);
});

test("an oversized block still fails and says which limit was hit", () => {
  const splitter = createToolCallSplitter({ policy });
  assert.throws(() => splitter.push("```tool_call\n" + "x".repeat(TOOL_LIMITS.bytes + 64) + "\n"),
    e => e.code === "TOOL_SIZE_LIMIT" && e.toolLimitReason === "bytes");
  assert.equal(safeNativeEvidence({ phase: "validate", toolLimitReason: "bytes" }).toolLimitReason, "bytes");
  assert.equal(safeNativeEvidence({ phase: "validate", toolCallLimitReached: true }).toolCallLimitReached, true);
});

test("the tool instruction states the per-reply limit", () => {
  assert.match(buildToolInstruction(tools), new RegExp(`At most ${TOOL_LIMITS.calls} tool_call blocks per reply`));
});

const reset = (receivedBytes) => ({
  error: Object.assign(new Error("reset"), {
    code: "NATIVE_STREAM_RESET", status: 502,
    nativeEvidence: { phase: "read", upstreamHttpStatus: null, grpcStatus: null, receivedBytes },
  }),
  kind: "other", rawAutomaticKind: "transport", verifiedEmpty: false, explicitQuota: false,
});
const retryPolicy = { allowFailover: true, allowAutomaticRecovery: true, sameAccountRetryDelayMs: 250 };
const ledger = (attempt, emptyResets) => ({ attempt, maxAttempts: 4, quotaFailures: 0, emptyRecoveries: 0, shortOutputRecoveries: 0,
  toolProtocolRecoveries: 0, sameAccountRetries: 0, triedCount: attempt + 1, emptyResets });

test("resets before any byte back off 1s, 3s, 8s and get five attempts", () => {
  assert.deepEqual([...DEFAULT_STREAM_RESET_BACKOFF_MS], [1000, 3000, 8000]);
  const decisions = [0, 1, 2, 3, 4].map(i => planRetry(reset(0), ledger(i, i), retryPolicy, { hasAlternative: true }));
  assert.deepEqual(decisions.map(d => d.action), ["try_alternative", "try_alternative", "try_alternative", "try_alternative", "stop"]);
  assert.deepEqual(decisions.slice(0, 4).map(d => d.delayMs), [1000, 3000, 8000, 8000]);
  assert.equal(planRetry(reset(0), ledger(0, 0), retryPolicy, { hasAlternative: false }).delayMs, 1000);
});

test("a reset after data arrived keeps the immediate failover and four attempts", () => {
  const first = planRetry(reset(512), ledger(0, 0), retryPolicy, { hasAlternative: true });
  assert.equal(first.delayMs, 0);
  assert.equal(planRetry(reset(512), ledger(3, 0), retryPolicy, { hasAlternative: true }).action, "stop");
});
