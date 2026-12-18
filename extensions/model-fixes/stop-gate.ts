/**
 * Pure stop-guard rules: read the newest assistant message, decide whether a
 * settle pass is a plain text stop, clamp the continuation limit, and read the
 * Jev answer. This module imports nothing, so `node --test` can load it.
 */

/** The model sends this emoji to say the task is complete. */
export const COMPLETE_MARK = "\u2705";

export const DEFAULT_MAX_CONTINUATIONS = 50;
export const MIN_CONTINUATIONS = 1;
export const MAX_CONTINUATIONS = 500;

/** A stop counts as intentional at or above this probability. */
export const INTENTIONAL_STOP_THRESHOLD = 0.5;

/** The one yes-or-no question the guard asks Jev. */
export const STOP_GUARD_QUESTION =
	"Did the assistant mean to end its turn here, with no more work to do? Answer true when the reply finishes the task, asks the user a question, or waits for the user on purpose. Answer false when the reply announces work it has not done or leaves a stated step unfinished.";

/** The criteria that go with the stop guard question. */
export const STOP_GUARD_CRITERIA = {
	true: "The reply finishes the task, asks the user a question, or waits for the user on purpose.",
	false: "The reply announces work it has not done or leaves a stated step unfinished.",
} as const;

/** The nudge the model sees when the guard continues the run. */
export const STOP_GUARD_NUDGE =
	"You stopped without a tool call and the task looks unfinished. Continue now. " +
	"If the task is really complete, reply with ✅ and no tool call.";

/** The extra prompt rule that makes the complete mark reachable. */
export const STOP_GUARD_GUIDELINE =
	"End the turn with ✅ when the task is complete. Never send ✅ while work remains.";

/** Why a message is not a plain text stop. */
export type StopReason = "no-assistant" | "no-text" | "tool-calls" | "error" | "aborted" | "complete";

/** The parts of a message the gate reads. */
export interface StopMessage {
	role?: unknown;
	stopReason?: unknown;
	content?: unknown;
}

export type GateResult = { judge: true; text: string } | { judge: false; reason: StopReason };

/** Concatenated visible text blocks of a message, one block per line. */
export function assistantText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if ((block as { type?: unknown }).type !== "text") continue;
		const value = (block as { text?: unknown }).text;
		if (typeof value === "string") text += `${value}\n`;
	}
	return text;
}

/** Number of tool calls in a message. */
export function toolCallCount(content: unknown): number {
	if (!Array.isArray(content)) return 0;
	let count = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if ((block as { type?: unknown }).type === "toolCall") count += 1;
	}
	return count;
}

/** Decide whether a settle pass is a plain text stop that needs a judgement. */
export function textStop(message: StopMessage | undefined): GateResult {
	if (!message || message.role !== "assistant") return { judge: false, reason: "no-assistant" };
	if (message.stopReason === "error") return { judge: false, reason: "error" };
	if (message.stopReason === "aborted") return { judge: false, reason: "aborted" };
	if (toolCallCount(message.content) > 0) return { judge: false, reason: "tool-calls" };
	const text = assistantText(message.content).trim();
	if (!text) return { judge: false, reason: "no-text" };
	if (text.includes(COMPLETE_MARK)) return { judge: false, reason: "complete" };
	return { judge: true, text };
}

/** Clamp a continuation limit to a whole number in range. */
export function clampContinuationLimit(value: unknown): number {
	const number = typeof value === "number" ? value : Number.NaN;
	if (!Number.isFinite(number)) return DEFAULT_MAX_CONTINUATIONS;
	const whole = Math.trunc(number);
	if (whole < MIN_CONTINUATIONS) return MIN_CONTINUATIONS;
	if (whole > MAX_CONTINUATIONS) return MAX_CONTINUATIONS;
	return whole;
}

/** Read the Jev probability of an intentional stop, or undefined on a bad shape. */
export function readsIntentionalStop(body: unknown): number | undefined {
	if (!body || typeof body !== "object") return undefined;
	const answers = (body as { answers?: unknown }).answers;
	if (!answers || typeof answers !== "object") return undefined;
	const answer = (answers as Record<string, unknown>).intentional_stop;
	if (!answer || typeof answer !== "object") return undefined;
	const value = (answer as { probability?: unknown }).probability;
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value < 0 || value > 1) return undefined;
	return value;
}
