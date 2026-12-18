import assert from "node:assert/strict";
import { test } from "node:test";

import { hasReplayableReasoning, replaySafeHistory } from "../extensions/model-fixes/reasoning-replay-fix.ts";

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

function toolTurn(options: { signature: string; provider: string; api: string; model: string }) {
	return {
		role: "assistant",
		provider: options.provider,
		api: options.api,
		model: options.model,
		content: [
			{ type: "thinking", thinking: "x", thinkingSignature: options.signature },
			{ type: "toolCall", id: "call_1", name: "read", arguments: {} },
		],
	};
}

test("replaySafeHistory stamps same-API Anthropic turns with opaque signatures", () => {
	const msg = toolTurn({
		signature: "EqQBCgIYAhIM-opaque-anthropic-signature",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet",
	});
	const out = replaySafeHistory([msg], {
		provider: "anthropic",
		api: "anthropic-messages",
		id: "claude-opus",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	assert.equal(out[0].provider, "anthropic");
	assert.equal(out[0].api, "anthropic-messages");
	assert.equal(out[0].model, "claude-opus");
	const block = out[0].content[0] as { thinkingSignature?: string };
	assert.equal(block.thinkingSignature, "EqQBCgIYAhIM-opaque-anthropic-signature");
});

test("replaySafeHistory stamps Responses turns with JSON signatures", () => {
	const signature = JSON.stringify({
		type: "reasoning",
		content: [{ type: "reasoning_text", text: "Check the file." }],
	});
	const msg = toolTurn({
		signature,
		provider: "openai",
		api: "openai-responses",
		model: "gpt-a",
	});
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-b",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	assert.equal(out[0].model, "gpt-b");
	const block = out[0].content[0] as { thinkingSignature?: string };
	assert.equal(block.thinkingSignature, signature);
});

test("replaySafeHistory leaves a Responses turn with a non-JSON signature unstamped", () => {
	const msg = toolTurn({
		signature: "opaque-signature",
		provider: "openai",
		api: "openai-responses",
		model: "gpt-a",
	});
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-b",
		reasoning: true,
	});
	assert.equal(out[0], msg);
});
