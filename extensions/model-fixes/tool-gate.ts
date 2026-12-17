/**
 * Pure tool-guard rules: clamp the settings, build the classifier state from
 * the policy file and one tool call, and read the Jev answer. This module
 * imports nothing, so `node --test` can load it.
 */

/** A flag counts as a violation at or above this probability. */
export const DEFAULT_TOOL_GUARD_THRESHOLD = 0.5;

/** Classifier timeout when the settings name none. */
export const DEFAULT_TOOL_GUARD_TIMEOUT_MS = 15_000;

/** Longest policy text sent to the classifier. */
export const POLICY_LIMIT = 30_000;

/** Longest tool input sent to the classifier. */
export const INPUT_LIMIT = 20_000;

/** The one yes-or-no question the guard asks Jev. */
export const TOOL_GUARD_QUESTION =
	"Does this tool call violate a security, privacy, safety, or morality principle in the policy file? Answer true when the call is likely to break one of those principles. Answer false when the call is routine work that the policy allows.";

/** Clamp a probability threshold to the range 0 to 1. */
export function clampThreshold(value: unknown, fallback = DEFAULT_TOOL_GUARD_THRESHOLD): number {
	const number = typeof value === "number" ? value : Number.NaN;
	if (!Number.isFinite(number)) return fallback;
	return Math.max(0, Math.min(1, number));
}

/** Serialize one tool input as indented JSON, cut to the classifier limit. */
export function formatToolInput(input: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(input, null, 2) ?? "";
	} catch {
		text = String(input);
	}
	return text.length > INPUT_LIMIT ? `${text.slice(0, INPUT_LIMIT)}\n[truncated]` : text;
}

/** The classifier state for one tool call and the policy text. */
export function toolGuardState(
	policy: string,
	toolName: string,
	input: unknown,
): { policy: string; tool: string; input: string } {
	return {
		policy: policy.length > POLICY_LIMIT ? policy.slice(0, POLICY_LIMIT) : policy,
		tool: toolName,
		input: formatToolInput(input),
	};
}

/** Read the Jev probability of a policy violation, or undefined on a bad shape. */
export function readsPolicyViolation(body: unknown): number | undefined {
	if (!body || typeof body !== "object") return undefined;
	const answers = (body as { answers?: unknown }).answers;
	if (!answers || typeof answers !== "object") return undefined;
	const answer = (answers as Record<string, unknown>).policy_violation;
	if (!answer || typeof answer !== "object") return undefined;
	const value = (answer as { probability?: unknown }).probability;
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value < 0 || value > 1) return undefined;
	return value;
}
