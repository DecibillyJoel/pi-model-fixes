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
import { loadConfig, sessionKey, type StopGuardConfig } from "./config.js";
import {
	clampContinuationLimit,
	INTENTIONAL_STOP_THRESHOLD,
	readsIntentionalStop,
	STOP_GUARD_CRITERIA,
	STOP_GUARD_GUIDELINE,
	STOP_GUARD_NUDGE,
	STOP_GUARD_QUESTION,
	textStop,
} from "./stop-gate.js";

export { STOP_GUARD_GUIDELINE, STOP_GUARD_NUDGE };

/** Custom message type of the nudge. */
export const STOP_GUARD_CUSTOM_TYPE = "model-fixes-stop-guard";

/** Longest transcript prefix sent to the classifier. */
export const STATE_LIMIT = 4000;

interface StopGuardSessionState {
	continuations: number;
	warned: boolean;
}

const sessionStates = new Map<string, StopGuardSessionState>();

function stateFor(session: string): StopGuardSessionState {
	let state = sessionStates.get(session);
	if (!state) {
		state = { continuations: 0, warned: false };
		sessionStates.set(session, state);
	}
	return state;
}

/** The parts of an assistant message the gate reads. */
export interface AssistantMessageLike {
	role?: string;
	stopReason?: string;
	content?: unknown;
}

/** The most recent assistant message of the model context, if there is one. */
export function lastAssistantMessage(
	messages: ReadonlyArray<AssistantMessageLike> | undefined,
): AssistantMessageLike | undefined {
	const count = messages?.length ?? 0;
	for (let index = count - 1; index >= 0; index -= 1) {
		const message = messages?.[index];
		if (!message || message.role !== "assistant") continue;
		return message;
	}
	return undefined;
}

/** Report a guard problem once per session. */
function warnOnce(ctx: ExtensionContext, state: StopGuardSessionState, text: string): void {
	if (state.warned) return;
	state.warned = true;
	if (ctx.hasUI) ctx.ui.notify(text, "info");
	else console.error(text);
}

/** Reject when the signal aborts, even if the provider ignores the signal. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.reject(new Error("aborted"));
	}
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			promise.catch(() => {});
			reject(new Error("aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** Ask the classifier for the probability that the model meant to stop. */
export async function judgeStop(
	ctx: ExtensionContext,
	text: string,
	config: StopGuardConfig,
): Promise<number | undefined> {
	if (ctx.signal?.aborted) return undefined;
	const model = ctx.modelRegistry.findOfType("classifier", config.provider, config.model);
	if (!model) return undefined;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), config.timeoutMs);
	const external = ctx.signal;
	const onExternalAbort = () => controller.abort();
	if (external) {
		if (external.aborted) controller.abort();
		else external.addEventListener("abort", onExternalAbort, { once: true });
	}
	try {
		const result = await abortable(
			ctx.modelRegistry.classify(
				model,
				{
					state: { text: text.slice(0, STATE_LIMIT) },
					questions: {
						intentional_stop: {
							type: "bool",
							instructions: config.question,
							criteria: { true: config.criteria.true, false: config.criteria.false },
						},
					},
				},
				{ signal: controller.signal },
			),
			controller.signal,
		);
		if (result.stopReason !== "stop") return undefined;
		return readsIntentionalStop(result);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		external?.removeEventListener("abort", onExternalAbort);
	}
}

export default function registerStopGuard(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		sessionStates.delete(sessionKey(ctx));
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		sessionStates.delete(sessionKey(ctx));
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const state = stateFor(sessionKey(ctx));
		state.continuations = 0;
		const config = await loadConfig(sessionKey(ctx));
		if (!config.stopGuard.enabled) return;
		event.systemPromptOptions.promptGuidelines.push(config.stopGuard.guideline);
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		const session = sessionKey(ctx);
		const state = stateFor(session);
		const config = await loadConfig(session);
		if (!config.stopGuard.enabled) return;
		const limit = clampContinuationLimit(config.stopGuard.maxContinuations);
		if (state.continuations >= limit) return;
		const messages = event.context.llmMessages as unknown as ReadonlyArray<AssistantMessageLike> | undefined;
		const gate = textStop(lastAssistantMessage(messages));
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
					state,
					`Stop guard is idle: no classifier ${config.stopGuard.provider}/${config.stopGuard.model} is available.`,
				);
			}
			return;
		}
		if (probability >= INTENTIONAL_STOP_THRESHOLD) return;
		state.continuations += 1;
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: STOP_GUARD_CUSTOM_TYPE,
					content: config.stopGuard.nudge,
					display: true,
				},
			],
			continue: true,
		};
	});
}
