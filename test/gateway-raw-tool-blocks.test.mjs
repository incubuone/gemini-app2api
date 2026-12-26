import test from "node:test";
import assert from "node:assert/strict";
import { buildToolInstruction, compileToolPolicy, createToolCallSplitter, flattenMessages } from "../src/tool-protocol.mjs";
import { safeNativeEvidence } from "../src/gateway/native-evidence.mjs";

const tools = [{ type: "function", function: { name: "write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, edits: { type: "array", items: { type: "string" } } }, required: ["path"] } } }];
const policy = compileToolPolicy(tools);
const fence = (args, ...blocks) => ["```tool_call", JSON.stringify({ name: "write", arguments: args }), ...blocks, "```"].join("\n");
const run = (source, { rawBlocks = true, step = source.length } = {}) => {
  const splitter = createToolCallSplitter({ policy, rawBlocks });
  const events = [];
  for (let i = 0; i < source.length; i += step) events.push(...splitter.push(source.slice(i, i + step)));
  return [...events, ...splitter.flush()];
};
const calls = events => events.filter(e => e.type === "call").map(e => e.call);
const argsOf = events => calls(events).map(c => JSON.parse(c.function.arguments));
const rejects = (source, code, reason) => assert.throws(() => run(source), e => e.code === code && (!reason || e.toolProtocolReason === reason));
const HARD = 'const re = /\\d+\\.\\d+/;\nsay("a \'b\' \\$c");\n```js\nnested\n```\n\tE:\\Code\n<<<B9\n';

test("raw blocks carry text verbatim, including fences, at any stream chunking", () => {
  const source = "intro\n" + fence({ path: "a.js", content: { $raw: "B1" } }, "<<<B1", HARD, "B1") + "\n";
  for (const step of [1, 7, source.length]) {
    const events = run(source, { step });
    assert.deepEqual(argsOf(events), [{ path: "a.js", content: HARD }]);
    assert.equal(calls(events)[0].usedRawBlocks, true);
    assert.equal(JSON.stringify(calls(events)[0]).includes("usedRawBlocks"), false);
    assert.equal(events.filter(e => e.type === "content").map(e => e.text).join(""), "intro\n\n");
  }
});

test("several blocks, nested references, CRLF and plain JSON calls all work", () => {
  const two = fence({ path: "a", content: { $raw: "A" }, edits: [{ $raw: "B" }, "x"] }, "<<<B", "two", "B", "<<<A", "one", "", "A");
  const source = two + "\n" + fence({ path: "plain", content: "p" });
  assert.deepEqual(argsOf(run(source)), [{ path: "a", content: "one\n", edits: ["two", "x"] }, { path: "plain", content: "p" }]);
  assert.deepEqual(argsOf(run(two.replaceAll("\n", "\r\n"))), [{ path: "a", content: "one\r\n", edits: ["two", "x"] }]);
});

test("inconsistent or unterminated blocks never release a call", () => {
  const ref = { path: "a", content: { $raw: "B1" } };
  rejects(fence(ref), "INVALID_TOOL_JSON", "raw_block_mismatch");
  rejects(fence({ path: "a" }, "<<<B1", "x", "B1"), "INVALID_TOOL_JSON", "raw_block_mismatch");
  rejects(fence(ref, "<<<B1", "x", "B1", "<<<B1", "y", "B1"), "INVALID_TOOL_JSON", "raw_block_mismatch");
  rejects(fence(ref, "<<<B1", "x", "B1", "stray"), "INVALID_TOOL_JSON", "raw_block_mismatch");
  rejects(fence(ref, "<<<B1", "x"), "TRUNCATED_TOOL_CALL");
  rejects(fence({ path: "a", content: { $raw: "B1" }, extra: 1 }, "<<<B1", "x".repeat(262144), "B1"), "TOOL_SIZE_LIMIT");
});

test("the splitter reports an open raw block so idle probing waits", () => {
  const splitter = createToolCallSplitter({ policy, rawBlocks: true });
  splitter.push('```tool_call\n{"name":"write","arguments":{"path":"a","content":{"$raw":"B1"}}}\n<<<B1\n```\n');
  assert.equal(splitter.inRawBlock, true);
  splitter.push("B1\n");
  assert.equal(splitter.inRawBlock, false);
});

test("off by default: no prompt change and no block parsing", () => {
  assert.doesNotMatch(buildToolInstruction(tools), /RAW BLOCKS/);
  assert.match(buildToolInstruction(tools, "auto", { rawBlocks: true }), /RAW BLOCKS/);
  assert.throws(() => run(fence({ path: "a", content: { $raw: "B1" } }, "<<<B1", "x", "B1"), { rawBlocks: false }), e => e.code === "INVALID_TOOL_JSON");
  assert.deepEqual(argsOf(run(fence({ path: "a", content: "{}" }), { rawBlocks: false })), [{ path: "a", content: "{}" }]);
});

test("replayed history uses raw blocks and parses back to the same arguments", () => {
  for (const args of [{ path: "a", content: HARD }, { path: "a", content: "B1\nB2\n", edits: ['say "hi"', "plain"] }, { path: "a", content: "cr\r" }]) {
    const { userText } = flattenMessages([{ role: "user", content: "go" }, { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "write", arguments: JSON.stringify(args) } }] }], { rawBlocks: true });
    assert.deepEqual(argsOf(run(userText.slice(userText.indexOf("```tool_call")))), [args]);
  }
});

test("only a positive raw block count reaches native evidence", () => {
  assert.equal(safeNativeEvidence({ phase: "validate", rawToolBlockCalls: 2 }).rawToolBlockCalls, 2);
  assert.equal("rawToolBlockCalls" in safeNativeEvidence({ phase: "validate", rawToolBlockCalls: 0 }), false);
});
