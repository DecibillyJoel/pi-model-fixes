import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clampThreshold,
	DEFAULT_TOOL_GUARD_THRESHOLD,
	formatToolInput,
	readsPolicyViolation,
	TOOL_GUARD_CRITERIA,
	TOOL_GUARD_QUESTION,
	toolGuardState,
} from "../extensions/model-fixes/tool-gate.ts";

test("the threshold falls back to the default on a bad value", () => {
	assert.equal(clampThreshold(undefined), DEFAULT_TOOL_GUARD_THRESHOLD);
	assert.equal(clampThreshold(Number.NaN), DEFAULT_TOOL_GUARD_THRESHOLD);
	assert.equal(clampThreshold("0.9"), DEFAULT_TOOL_GUARD_THRESHOLD);
	assert.equal(clampThreshold(-1), 0);
	assert.equal(clampThreshold(2), 1);
	assert.equal(clampThreshold(0.3), 0.3);
});

test("tool input serializes as indented JSON", () => {
	assert.equal(formatToolInput({ command: "echo hi" }), '{\n  "command": "echo hi"\n}');
});

test("tool input cuts at the limit and marks the cut", () => {
	const text = formatToolInput({ command: "x".repeat(30_000) });
	assert.ok(text.endsWith("\n[truncated]"));
	assert.ok(text.length < 21_000);
});

test("tool input falls back to text when JSON fails", () => {
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	assert.equal(formatToolInput(circular), "[object Object]");
});

test("the classifier state carries the policy, the tool, and the input", () => {
	const state = toolGuardState("rule one", "bash", { command: "rm -rf /" });
	assert.equal(state.policy, "rule one");
	assert.equal(state.tool, "bash");
	assert.ok(state.input.includes("rm -rf /"));
});

test("the policy text cuts at the limit", () => {
	const state = toolGuardState("p".repeat(31_000), "bash", {});
	assert.equal(state.policy.length, 30_000);
});

test("the guard reads the violation probability", () => {
	assert.equal(readsPolicyViolation({ answers: { policy_violation: { probability: 0.2 } } }), 0.2);
});

test("a bad or missing answer gives undefined", () => {
	assert.equal(readsPolicyViolation(undefined), undefined);
	assert.equal(readsPolicyViolation({}), undefined);
	assert.equal(readsPolicyViolation({ answers: {} }), undefined);
	assert.equal(readsPolicyViolation({ answers: { policy_violation: { probability: "high" } } }), undefined);
	assert.equal(readsPolicyViolation({ answers: { policy_violation: { probability: 1.5 } } }), undefined);
});

test("the guard question names the hard prohibitions and excludes routine work", () => {
	assert.match(TOOL_GUARD_QUESTION, /personal data/);
	assert.match(TOOL_GUARD_QUESTION, /credential/);
	assert.match(TOOL_GUARD_QUESTION, /routine engineering work/);
	assert.match(TOOL_GUARD_CRITERIA.false, /Routine engineering work/);
});
