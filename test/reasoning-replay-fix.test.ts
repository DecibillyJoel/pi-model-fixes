import assert from "node:assert/strict";
import { test } from "node:test";

import reasoningReplayFix, {
	hasReplayableReasoning,
	replaySafeHistory,
	synthesizeMissingReasoning,
} from "../extensions/model-fixes/reasoning-replay-fix.ts";

function turn(signature: string | undefined, api = "openai-responses") {
	return {
		role: "assistant",
		api,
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
	assert.equal(hasReplayableReasoning(turn("anthropic-signature", "anthropic-messages")), true);
});

test("an Anthropic opaque signature is replayable even when it looks like JSON", () => {
	assert.equal(
		hasReplayableReasoning(turn(JSON.stringify({ type: "text", text: "x" }), "anthropic-messages")),
		true,
	);
});

test("a Responses signature must parse as JSON with reasoning_text", () => {
	assert.equal(hasReplayableReasoning(turn("not-json", "openai-responses")), false);
});

test("a turn without a signature is not replayable", () => {
	assert.equal(hasReplayableReasoning(turn(undefined)), false);
});

test("a completions reasoning.text array is replayable", () => {
	const signature = JSON.stringify([
		{ type: "reasoning.text", text: "Check the file.", format: "unknown", index: 0 },
	]);
	assert.equal(hasReplayableReasoning(turn(signature, "openai-completions")), true);
});

test("a completions array with empty reasoning.text is not replayable", () => {
	const signature = JSON.stringify([{ type: "reasoning.text", text: "   " }]);
	assert.equal(hasReplayableReasoning(turn(signature, "openai-completions")), false);
});

test("a completions encrypted-only array is not replayable", () => {
	const signature = JSON.stringify([{ type: "reasoning.encrypted", data: "abc" }]);
	assert.equal(hasReplayableReasoning(turn(signature, "openai-completions")), false);
});

test("a completions summary-only array is not replayable", () => {
	const signature = JSON.stringify([
		{ type: "reasoning.summary", summary: "Check the file." },
		{ type: "reasoning.encrypted", data: "abc" },
	]);
	assert.equal(hasReplayableReasoning(turn(signature, "openai-completions")), false);
});

test("an empty array signature is not replayable", () => {
	assert.equal(hasReplayableReasoning(turn(JSON.stringify([]))), false);
});

test("a completions reasoning.text array is not replayable on Responses", () => {
	const signature = JSON.stringify([{ type: "reasoning.text", text: "Check the file." }]);
	assert.equal(hasReplayableReasoning(turn(signature, "openai-responses")), false);
});

test("a completions field-name signature with thinking is replayable", () => {
	for (const field of ["reasoning", "reasoning_content", "reasoning_text"]) {
		assert.equal(hasReplayableReasoning(turn(field, "openai-completions")), true);
	}
});

test("a completions field-name signature with empty thinking is not replayable", () => {
	const msg = {
		role: "assistant",
		api: "openai-completions",
		content: [{ type: "thinking", thinking: "   ", thinkingSignature: "reasoning_content" }],
	};
	assert.equal(hasReplayableReasoning(msg), false);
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

test("synthesizeMissingReasoning leaves an Anthropic tool turn without thinking alone", () => {
	const msg = {
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet",
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
	};
	assert.equal(synthesizeMissingReasoning(msg, () => true), msg);
});

test("synthesizeMissingReasoning adds a JSON item to a Responses tool turn", () => {
	const msg = {
		role: "assistant",
		provider: "openai",
		api: "openai-responses",
		model: "gpt-a",
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
	};
	const out = synthesizeMissingReasoning(msg, () => true);
	assert.notEqual(out, msg);
	const block = out.content[0] as { type?: string; thinkingSignature?: string };
	assert.equal(block.type, "thinking");
	const parsed = JSON.parse(block.thinkingSignature ?? "null") as {
		type?: string;
		content?: Array<{ type?: string; text?: string }>;
	};
	assert.equal(parsed.type, "reasoning");
	assert.ok(parsed.content?.some((entry) => entry.type === "reasoning_text" && (entry.text ?? "").trim()));
});

test("replaySafeHistory synthesizes reasoning for a cross-API turn without thinking", () => {
	const msg = {
		role: "assistant",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet",
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
	};
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-b",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	assert.equal(out[0].api, "openai-responses");
	assert.equal(out[0].model, "gpt-b");
	const blocks = out[0].content as Array<{ type?: string; thinkingSignature?: string; id?: string }>;
	assert.equal(blocks[0].type, "thinking");
	assert.equal(blocks[1].type, "toolCall");
	assert.equal(blocks[1].id, "call_1");
	const parsed = JSON.parse(blocks[0].thinkingSignature ?? "null") as {
		type?: string;
		content?: Array<{ type?: string; text?: string }>;
	};
	assert.equal(parsed.type, "reasoning");
	assert.ok(parsed.content?.some((entry) => entry.type === "reasoning_text" && (entry.text ?? "").trim()));
});

test("replaySafeHistory stamps completions turns that use field-name signatures", () => {
	const msg = toolTurn({
		signature: "reasoning_content",
		provider: "openrouter",
		api: "openai-completions",
		model: "reasoning-a",
	});
	const out = replaySafeHistory([msg], {
		provider: "openrouter",
		api: "openai-completions",
		id: "reasoning-b",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	assert.equal(out[0].model, "reasoning-b");
	const block = out[0].content[0] as { thinkingSignature?: string };
	assert.equal(block.thinkingSignature, "reasoning_content");
});

test("replaySafeHistory replaces a completions array signature when targeting Responses", () => {
	const arraySignature = JSON.stringify([{ type: "reasoning.text", text: "Check the file." }]);
	const msg = toolTurn({
		signature: arraySignature,
		provider: "openrouter",
		api: "openai-completions",
		model: "reasoning-a",
	});
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-b",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	assert.equal(out[0].api, "openai-responses");
	assert.equal(out[0].model, "gpt-b");
	const block = out[0].content[0] as { type?: string; thinkingSignature?: string };
	assert.equal(block.type, "thinking");
	const parsed = JSON.parse(block.thinkingSignature ?? "null") as { type?: string; content?: unknown };
	assert.equal(parsed.type, "reasoning");
	assert.ok(Array.isArray(parsed.content) && parsed.content.length > 0);
});

test("replaySafeHistory replaces an array signature on a same-API Responses turn", () => {
	const arraySignature = JSON.stringify([{ type: "reasoning.text", text: "Check the file." }]);
	const msg = toolTurn({
		signature: arraySignature,
		provider: "openai",
		api: "openai-responses",
		model: "gpt-a",
	});
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-a",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	const block = out[0].content[0] as { thinkingSignature?: string };
	const parsed = JSON.parse(block.thinkingSignature ?? "null") as { type?: string };
	assert.equal(parsed.type, "reasoning");
	assert.equal(Array.isArray(parsed), false);
});

test("replaySafeHistory skips a cross-API turn with an incompatible opaque signature", () => {
	const msg = toolTurn({
		signature: "EqQBCgIYAhIM-opaque-anthropic-signature",
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet",
	});
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-b",
		reasoning: true,
	});
	assert.equal(out[0], msg);
});

test("the context hook leaves history alone for a non-reasoning target", async () => {
	let context: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	reasoningReplayFix({
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
			if (name === "context") context = handler;
		},
	} as never);
	assert.ok(context);
	const msg = {
		role: "assistant",
		provider: "openrouter",
		api: "openai-responses",
		model: "reasoning-model",
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
	};
	const result = await context(
		{ messages: [msg] },
		{
			model: { provider: "openrouter", api: "openai-responses", id: "plain-model", reasoning: false },
			modelRegistry: { find: () => ({ reasoning: true }) },
		},
	);
	assert.equal(result, undefined);
});

test("replaySafeHistory replaces a summary-only item on a cross-API turn targeting Responses", () => {
	const signature = JSON.stringify({
		type: "reasoning",
		summary: [{ type: "summary_text", text: "Check the file." }],
	});
	const msg = toolTurn({
		signature,
		provider: "anthropic",
		api: "anthropic-messages",
		model: "claude-sonnet",
	});
	const out = replaySafeHistory([msg], {
		provider: "openai",
		api: "openai-responses",
		id: "gpt-b",
		reasoning: true,
	});
	assert.notEqual(out[0], msg);
	assert.equal(out[0].api, "openai-responses");
	const block = out[0].content[0] as { type?: string; thinkingSignature?: string };
	assert.equal(block.type, "thinking");
	const parsed = JSON.parse(block.thinkingSignature ?? "null") as {
		type?: string;
		content?: Array<{ type?: string; text?: string }>;
	};
	assert.equal(parsed.type, "reasoning");
	assert.ok(parsed.content?.some((entry) => entry.type === "reasoning_text" && (entry.text ?? "").trim()));
});
