import assert from "node:assert/strict";
import { test } from "node:test";

import { hasReplayableReasoning } from "../extensions/model-fixes/reasoning-replay-fix.ts";

function turn(signature: string | undefined) {
	return {
		role: "assistant",
		content: [{ type: "thinking", thinking: "x", thinkingSignature: signature }],
	};
}

test("a reasoning item with reasoning_text is replayable", () => {
	const signature = JSON.stringify({
		type: "reasoning",
		content: [{ type: "reasoning_text", text: "Check the file." }],
	});
	assert.equal(hasReplayableReasoning(turn(signature)), true);
});

test("a summary-only reasoning item is not replayable", () => {
	const signature = JSON.stringify({
		type: "reasoning",
		summary: [{ type: "summary_text", text: "Check the file." }],
	});
	assert.equal(hasReplayableReasoning(turn(signature)), false);
});

test("a reasoning item with empty reasoning_text is not replayable", () => {
	const signature = JSON.stringify({
		type: "reasoning",
		content: [{ type: "reasoning_text", text: "   " }],
	});
	assert.equal(hasReplayableReasoning(turn(signature)), false);
});

test("a non-reasoning JSON item is not replayable", () => {
	assert.equal(hasReplayableReasoning(turn(JSON.stringify({ type: "text", text: "x" }))), false);
	assert.equal(hasReplayableReasoning(turn(JSON.stringify({ foo: 1 }))), false);
	assert.equal(hasReplayableReasoning(turn(JSON.stringify("reasoning"))), false);
});

test("a non-JSON signature is left alone", () => {
	assert.equal(hasReplayableReasoning(turn("anthropic-signature")), true);
});

test("a turn without a signature is not replayable", () => {
	assert.equal(hasReplayableReasoning(turn(undefined)), false);
});

test("a completions reasoning.text array is replayable", () => {
	const signature = JSON.stringify([
		{ type: "reasoning.text", text: "Check the file.", format: "unknown", index: 0 },
	]);
	assert.equal(hasReplayableReasoning(turn(signature)), true);
});

test("a completions array with empty reasoning.text is not replayable", () => {
	const signature = JSON.stringify([{ type: "reasoning.text", text: "   " }]);
	assert.equal(hasReplayableReasoning(turn(signature)), false);
});

test("a completions encrypted-only array is not replayable", () => {
	const signature = JSON.stringify([{ type: "reasoning.encrypted", data: "abc" }]);
	assert.equal(hasReplayableReasoning(turn(signature)), false);
});

test("a completions summary-only array is not replayable", () => {
	const signature = JSON.stringify([
		{ type: "reasoning.summary", summary: "Check the file." },
		{ type: "reasoning.encrypted", data: "abc" },
	]);
	assert.equal(hasReplayableReasoning(turn(signature)), false);
});

test("an empty array signature is not replayable", () => {
	assert.equal(hasReplayableReasoning(turn(JSON.stringify([]))), false);
});
