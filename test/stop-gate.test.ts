import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assistantText,
	clampContinuationLimit,
	COMPLETE_MARK,
	DEFAULT_MAX_CONTINUATIONS,
	MAX_CONTINUATIONS,
	MIN_CONTINUATIONS,
	readsIntentionalStop,
	textStop,
	toolCallCount,
} from "../extensions/model-fixes/stop-gate.ts";

function reply(text: string, extra: Record<string, unknown> = {}) {
	return { role: "assistant", stopReason: "stop", content: [{ type: "text", text }], ...extra };
}

test("plain text asks for a judgement", () => {
	assert.deepEqual(textStop(reply("Let me check the file.")), {
		judge: true,
		text: "Let me check the file.",
	});
});

test("a tool call means pi already continues", () => {
	const message = reply("Checking now.", { content: [{ type: "text", text: "Checking now." }, { type: "toolCall", id: "1", name: "read", arguments: {} }] });
	assert.deepEqual(textStop(message), { judge: false, reason: "tool-calls" });
});

test("an error stop is not a text stop", () => {
	assert.deepEqual(textStop(reply("boom", { stopReason: "error" })), { judge: false, reason: "error" });
});

test("an aborted stop is not a text stop", () => {
	assert.deepEqual(textStop(reply("cancelled", { stopReason: "aborted" })), { judge: false, reason: "aborted" });
});

test("the complete mark ends the guard", () => {
	assert.deepEqual(textStop(reply(`All done ${COMPLETE_MARK}`)), { judge: false, reason: "complete" });
});

test("empty and blank text is not a text stop", () => {
	assert.deepEqual(textStop(reply("")), { judge: false, reason: "no-text" });
	assert.deepEqual(textStop(reply("   \n ")), { judge: false, reason: "no-text" });
});

test("a missing or non-assistant message is not a text stop", () => {
	assert.deepEqual(textStop(undefined), { judge: false, reason: "no-assistant" });
	assert.deepEqual(textStop({ role: "user", content: [{ type: "text", text: "hi" }] }), {
		judge: false,
		reason: "no-assistant",
	});
});

test("assistantText joins text blocks and ignores other blocks", () => {
	const text = assistantText([{ type: "thinking", text: "hidden" }, { type: "text", text: "one" }, { type: "text", text: "two" }]);
	assert.equal(text.trim(), "one\ntwo");
	assert.equal(assistantText(undefined), "");
});

test("toolCallCount counts tool call blocks only", () => {
	assert.equal(toolCallCount([{ type: "text", text: "x" }, { type: "toolCall" }, { type: "toolCall" }]), 2);
	assert.equal(toolCallCount("nope"), 0);
});

test("the continuation limit clamps to a whole number in range", () => {
	assert.equal(clampContinuationLimit(undefined), DEFAULT_MAX_CONTINUATIONS);
	assert.equal(clampContinuationLimit("7"), DEFAULT_MAX_CONTINUATIONS);
	assert.equal(clampContinuationLimit(Number.NaN), DEFAULT_MAX_CONTINUATIONS);
	assert.equal(clampContinuationLimit(0), MIN_CONTINUATIONS);
	assert.equal(clampContinuationLimit(-5), MIN_CONTINUATIONS);
	assert.equal(clampContinuationLimit(501), MAX_CONTINUATIONS);
	assert.equal(clampContinuationLimit(12), 12);
	assert.equal(clampContinuationLimit(3.9), 3);
	assert.equal(clampContinuationLimit(50), 50);
});

test("readsIntentionalStop reads answers.intentional_stop.probability", () => {
	assert.equal(readsIntentionalStop({ answers: { intentional_stop: { type: "bool", probability: 0.07 } } }), 0.07);
	assert.equal(readsIntentionalStop({ answers: {} }), undefined);
	assert.equal(readsIntentionalStop({ answers: { intentional_stop: { probability: "0.2" } } }), undefined);
	assert.equal(readsIntentionalStop({ answers: { intentional_stop: { probability: 1.5 } } }), undefined);
	assert.equal(readsIntentionalStop(undefined), undefined);
});
