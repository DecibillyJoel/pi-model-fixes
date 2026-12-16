/**
 * Stop guard: when a run settles on a plain text message while the task looks
 * unfinished, ask the classifier once and continue the run inside the same
 * turn.
 *
 * The guard is provider-agnostic. It asks whichever classifier the
 * `modelFixes.stopGuard` settings block names, through pi's model registry, so
 * the stored provider credential is used and no key is read from a file.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, type StopGuardConfig } from "./config.js";
import {
	clampContinuationLimit,
	INTENTIONAL_STOP_THRESHOLD,
	readsIntentionalStop,
	STOP_GUARD_QUESTION,
	textStop,
} from "./stop-gate.js";

/** Custom message type of the nudge. */
export const STOP_GUARD_CUSTOM_TYPE = "model-fixes-stop-guard";

/** The nudge the model sees when the guard continues the run. */
export const STOP_GUARD_NUDGE =
	"You stopped without a tool call and the task looks unfinished. Continue now. " +
	"If the task is really complete, reply with ✅ and no tool call.";

/** The extra prompt rule that makes the complete mark reachable. */
export const STOP_GUARD_GUIDELINE =
	"End the turn with ✅ when the task is complete. Never send ✅ while work remains.";

/** Longest transcript prefix sent to the classifier. */
export const STATE_LIMIT = 4000;

let continuations = 0;
let warned = false;

/** The parts of a session entry the guard reads. */
export interface SessionEntryLike {
	type?: string;
	message?: unknown;
}

/** The parts of an assistant message the gate reads. */
export interface AssistantMessageLike {
	role?: string;
	stopReason?: string;
	content?: unknown;
}

/** The most recent assistant message on the active branch, if there is one. */
export function lastAssistantMessage(
	entries: ReadonlyArray<SessionEntryLike>,
): AssistantMessageLike | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		const message = entry.message as AssistantMessageLike | undefined;
		if (!message || message.role !== "assistant") continue;
		return message;
	}
	return undefined;
}

/** Report a guard problem once per session. */
function warnOnce(ctx: ExtensionContext, text: string): void {
	if (warned) return;
	warned = true;
	if (ctx.hasUI) ctx.ui.notify(text, "info");
	else console.error(text);
}

/** Ask the classifier for the probability that the model meant to stop. */
export async function judgeStop(
	ctx: ExtensionContext,
	text: string,
	config: StopGuardConfig,
): Promise<number | undefined> {
	const model = ctx.modelRegistry.findOfType("classifier", config.provider, config.model);
	if (!model) return undefined;
	const result = await ctx.modelRegistry.classify(model, {
		state: { text: text.slice(0, STATE_LIMIT) },
		questions: {
			intentional_stop: {
				type: "bool",
				instructions: STOP_GUARD_QUESTION,
				criteria: {
					true: "The reply finishes the task, asks the user a question, or waits for the user on purpose.",
					false: "The reply announces work it has not done or leaves a stated step unfinished.",
				},
			},
		},
	});
	if (result.stopReason !== "stop") return undefined;
	return readsIntentionalStop(result);
}

export default function registerStopGuard(pi: ExtensionAPI): void {
	pi.on("before_agent_start", async (event, _ctx) => {
		continuations = 0;
		const config = await loadConfig();
		if (!config.stopGuard.enabled) return;
		event.systemPromptOptions.promptGuidelines.push(STOP_GUARD_GUIDELINE);
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		const config = await loadConfig();
		if (!config.stopGuard.enabled) return;
		const limit = clampContinuationLimit(config.stopGuard.maxContinuations);
		if (continuations >= limit) return;
		const entries = event.context.contextEntries as unknown as ReadonlyArray<SessionEntryLike>;
		const gate = textStop(lastAssistantMessage(entries));
		if (!gate.judge) return;
		const probability = await judgeStop(ctx, gate.text, config.stopGuard);
		if (probability === undefined) {
			const model = ctx.modelRegistry.findOfType(
				"classifier",
				config.stopGuard.provider,
				config.stopGuard.model,
			);
			if (!model) {
				warnOnce(
					ctx,
					`Stop guard is idle: no classifier ${config.stopGuard.provider}/${config.stopGuard.model} is available.`,
				);
			}
			return;
		}
		if (probability >= INTENTIONAL_STOP_THRESHOLD) return;
		continuations += 1;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: STOP_GUARD_CUSTOM_TYPE,
					content: STOP_GUARD_NUDGE,
					display: true,
				},
			],
			continue: true,
		};
	});
}
