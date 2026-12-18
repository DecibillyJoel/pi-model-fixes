/**
 * Tool guard: before each tool call runs, ask a decision model whether the call
 * would exfiltrate personal data, write or output a secret, or destroy user
 * data outside the project, as the global AGENTS.md file defines. A flagged
 * call gets a second review that includes the session transcript. Only a call
 * that both stages flag opens an approval window.
 *
 * The guard fails open by default. When the classifier is missing, fails, or
 * times out, or when the session cannot show the window, the call runs and one
 * warning is reported. The `stage1Failure`, `stage2Failure`, `headedFlag`,
 * `headlessFailure` and `headlessFlag` settings change that behaviour.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	getMarkdownTheme,
	getSelectListTheme,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	Key,
	Markdown,
	SelectList,
	Text,
	matchesKey,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { AGENT_DIR, loadConfig, sessionKey, type ToolGuardConfig } from "./config.js";
import {
	clipTranscript,
	clampThreshold,
	formatToolInput,
	readsPolicyViolation,
	toolGuardState,
	toolGuardTranscriptState,
	type TranscriptLine,
} from "./tool-gate.js";
import { nextOffset, scrollIndicator, viewportBudget, visibleWindow, wheelDelta } from "./viewport.js";

/** The policy file the guard checks tool calls against. */
export const POLICY_PATH = join(AGENT_DIR, "AGENTS.md");

/** Custom message type of the deny notice. */
export const TOOL_GUARD_CUSTOM_TYPE = "model-fixes-tool-guard";

/** Text the tool returns to the model when the user denies a call. */
export const DENIED_TEXT = "Denied: the user rejected this tool call. Nothing ran.";

interface ToolGuardSessionState {
	warned: boolean;
}

const sessionStates = new Map<string, ToolGuardSessionState>();
const policyCache = new Map<string, string>();

function stateFor(session: string): ToolGuardSessionState {
	let state = sessionStates.get(session);
	if (!state) {
		state = { warned: false };
		sessionStates.set(session, state);
	}
	return state;
}

/** Remove escape sequences and control characters that a terminal would obey. */
const ANSI_SEQUENCE = /(?:\x1b\[|\u009b)[0-9;]*[A-Za-z]/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/g;

function sanitizeText(raw: string): { text: string; stripped: boolean } {
	const text = raw.replace(ANSI_SEQUENCE, "").replace(CONTROL_CHARS, "");
	return { text, stripped: text !== raw };
}

/** Return a code fence that the body cannot close by accident. */
function codeFence(body: string): string {
	const runs = body.match(/`+/g) ?? [];
	const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
	return "`".repeat(Math.max(3, longest + 1));
}

/** Report a guard problem once per session. */
function warnOnce(ctx: ExtensionContext, text: string): void {
	const state = stateFor(sessionKey(ctx));
	if (state.warned) return;
	state.warned = true;
	if (ctx.hasUI) ctx.ui.notify(text, "info");
	else console.error(text);
}

/** Read the global policy file once and keep it for the session. */
export async function loadPolicy(session = "default"): Promise<string | undefined> {
	const cached = policyCache.get(session);
	if (cached !== undefined) return cached;
	try {
		const text = await readFile(POLICY_PATH, "utf8");
		policyCache.set(session, text);
		return text;
	} catch {
		return undefined;
	}
}

/** Clear the cached policy. With no session, clear every session cache. */
export function clearPolicyCache(session?: string): void {
	if (session === undefined) policyCache.clear();
	else policyCache.delete(session);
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

/** Read the classifier answers and return the violation probability. */
async function askClassifier(
	ctx: ExtensionContext,
	config: ToolGuardConfig,
	state: object,
	question: string,
	criteria: { true: string; false: string },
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
					state: state as never,
					questions: {
						policy_violation: {
							type: "bool",
							instructions: question,
							criteria,
						},
					},
				},
				{ signal: controller.signal },
			),
			controller.signal,
		);
		if (result.stopReason !== "stop") return undefined;
		return readsPolicyViolation(result);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
		external?.removeEventListener("abort", onExternalAbort);
	}
}

/** Ask the classifier for the probability that the call breaks the policy. */
export async function judgeToolCall(
	ctx: ExtensionContext,
	policy: string,
	toolName: string,
	input: unknown,
	config: ToolGuardConfig,
): Promise<number | undefined> {
	return askClassifier(
		ctx,
		config,
		toolGuardState(policy, toolName, input),
		config.question,
		config.criteria,
	);
}

/** Ask the classifier whether the call and its transcript commit a violation. */
export async function reviewToolCall(
	ctx: ExtensionContext,
	policy: string,
	toolName: string,
	input: unknown,
	transcript: string,
	config: ToolGuardConfig,
): Promise<number | undefined> {
	return askClassifier(
		ctx,
		config,
		toolGuardTranscriptState(policy, toolName, input, transcript),
		config.transcriptQuestion,
		config.transcriptCriteria,
	);
}

/** Read the session text without thinking blocks and tool outputs. */
export function readTranscript(ctx: ExtensionContext, current: TranscriptLine): TranscriptLine[] {
	const lines: TranscriptLine[] = [];
	let manager: ExtensionContext["sessionManager"] | undefined;
	try {
		manager = ctx.sessionManager;
	} catch {
		manager = undefined;
	}
	if (manager) {
		for (const entry of manager.getBranch()) {
			if (entry.type !== "message") continue;
			const message = entry.message as unknown as {
				role?: string;
				content?: unknown;
			};
			if (message.role === "user") {
				const text = readTextBlocks(message.content, ["text"]);
				if (text) lines.push({ role: "user", text });
			} else if (message.role === "assistant") {
				const text = readAssistantText(message.content);
				if (text) lines.push({ role: "assistant", text });
			}
		}
	}
	lines.push(current);
	return lines;
}

/** Join the text blocks of one message and skip every other block type. */
function readTextBlocks(content: unknown, kinds: readonly string[]): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as { type?: unknown; text?: unknown };
		if (typeof item.type !== "string" || !kinds.includes(item.type)) continue;
		if (typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
	}
	return parts.join("\n\n");
}

/** Join the assistant text and tool calls, and skip thinking blocks. */
function readAssistantText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
		if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
			parts.push(item.text.trim());
		} else if (item.type === "toolCall" && typeof item.name === "string") {
			parts.push(`${item.name} ${formatToolInput(item.arguments)}`);
		}
	}
	return parts.join("\n\n");
}

/** Approval window: the flagged tool call and the two actions. */
class ToolApprovalView implements Component {
	private readonly box = new Box(1, 1);
	private readonly body: Markdown;
	private readonly list: SelectList;
	private readonly status: Text;
	private readonly terminalRows: () => number;
	private readonly requestRender: () => void;
	private readonly done: (decision: "accept" | "deny") => void;
	private finished = false;
	private offset = 0;
	private bodyLines: string[] = [];
	private bodyWidth = 0;

	/** Take the viewport keys so the transcript does not scroll behind the window. */
	capturesViewportInput = true;

	constructor(
		toolName: string,
		input: string,
		probability: number,
		theme: Theme,
		terminalRows: () => number,
		requestRender: () => void,
		done: (decision: "accept" | "deny") => void,
	) {
		this.requestRender = requestRender;
		this.terminalRows = terminalRows;
		this.done = done;

		this.box.addChild(new Text(theme.fg("warning", theme.bold("Tool call flagged by the policy check")), 0, 0));
		this.box.addChild(new Text(theme.fg("text", `Tool: ${sanitizeText(toolName).text}`), 0, 1));
		this.box.addChild(new Text(theme.fg("muted", `Violation probability: ${probability.toFixed(2)}`), 0, 0));

		const fence = codeFence(input);
		const code = `${fence}json\n${input}\n${fence}`;
		this.body = new Markdown(code, 0, 1, getMarkdownTheme());
		this.box.addChild(this.body);

		this.list = new SelectList(
			[
				{ value: "deny", label: "Deny", description: "Block the call and stop the run" },
				{ value: "accept", label: "Accept", description: "Run the call as requested" },
			],
			2,
			getSelectListTheme(),
		);
		this.list.onSelect = (item) => this.settle(item.value as "accept" | "deny");
		this.list.onCancel = () => this.settle("deny");
		this.box.addChild(this.list);

		this.status = new Text("", 0, 0);
		this.box.addChild(this.status);
		this.box.addChild(
			new Text(
				theme.fg("dim", "up/down move, enter confirms, escape denies, pgup/pgdn scrolls the call"),
				0,
				1,
			),
		);
	}

	private settle(decision: "accept" | "deny"): void {
		this.finished = true;
		this.done(decision);
	}

	private viewportHeight(): number {
		return viewportBudget(this.terminalRows());
	}

	/** Paint the call body once at the dialog width, then show only the window slice. */
	private paintBody(width: number): void {
		const bodyWidth = Math.max(1, width - 2);
		if (this.bodyLines.length > 0 && this.bodyWidth === bodyWidth) return;
		this.bodyWidth = bodyWidth;
		this.bodyLines = [...this.body.render(bodyWidth)];
	}

	private describeWindow(): string {
		const window = visibleWindow(this.bodyLines.length, this.viewportHeight(), this.offset);
		return scrollIndicator(window.start, window.end, this.bodyLines.length);
	}

	private scroll(delta: number): void {
		this.paintBody(this.bodyWidth === 0 ? 80 : this.bodyWidth + 2);
		this.offset = nextOffset(this.offset, delta, this.bodyLines.length, this.viewportHeight());
		this.status.setText(this.describeWindow());
	}

	render(width: number): readonly string[] {
		this.paintBody(width);
		const viewport = this.viewportHeight();
		const window = visibleWindow(this.bodyLines.length, viewport, this.offset);
		this.offset = window.start;
		this.status.setText(this.describeWindow());

		const lines: string[] = [];
		for (const child of this.box.children) {
			if (child === this.body) {
				for (const line of this.bodyLines.slice(window.start, window.end)) lines.push(` ${line}`);
				continue;
			}
			lines.push(...child.render(width));
		}
		return lines;
	}

	handleInput(data: string): void {
		const page = Math.max(1, this.viewportHeight() - 1);
		if (matchesKey(data, Key.pageUp)) {
			this.scroll(-page);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.scroll(page);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.home)) {
			this.scroll(-Number.MAX_SAFE_INTEGER);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.end)) {
			this.scroll(Number.MAX_SAFE_INTEGER);
			this.requestRender();
			return;
		}
		this.list.handleInput(data);
		if (!this.finished) this.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const delta = wheelDelta(event);
		if (delta !== 0) {
			this.scroll(delta);
			this.requestRender();
			return { handled: true };
		}
		return this.box.handleMouse(event);
	}

	invalidate(): void {
		this.box.invalidate();
		this.bodyLines = [];
	}
}

/** Ask the user to accept or deny one flagged call. */
async function askUser(
	ctx: ExtensionContext,
	toolName: string,
	input: string,
	probability: number,
): Promise<"accept" | "deny"> {
	if (ctx.mode !== "tui" || !ctx.ui?.custom) return "accept";
	const decision = await ctx.ui.custom<"accept" | "deny">(
		(tui, theme, _keybindings, done) =>
			new ToolApprovalView(toolName, input, probability, theme, () => tui.terminal?.rows ?? 30, () => tui.requestRender(), done),
		{ blocked: { kind: "permission", message: "Review a flagged tool call" } },
	);
	// Escape, a cancelled window, and any unexpected result all deny.
	return decision === "accept" ? "accept" : "deny";
}

/** Block the call and stop the run. Queued messages return to the editor. */
function denyCall(ctx: ExtensionContext): { block: true; reason: string; terminate: true } {
	setTimeout(() => {
		try {
			ctx.abort();
		} catch {
			// The session can be inactive when the call is denied.
		}
	}, 0);
	return { block: true, reason: DENIED_TEXT, terminate: true };
}

/** True when the session can show a custom window. */
function isHeaded(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && Boolean(ctx.ui?.custom);
}

/** Explain why a stage could not run. */
function failureText(ctx: ExtensionContext, config: ToolGuardConfig, toolName: string, policyMissing: boolean): string {
	if (policyMissing) return `Tool guard is idle: no policy file at ${POLICY_PATH}.`;
	const model = ctx.modelRegistry.findOfType("classifier", config.provider, config.model);
	if (model) return `Tool guard could not get a classification for ${toolName}.`;
	return `Tool guard is idle: no classifier ${config.provider}/${config.model} is available.`;
}

/** Result of one stage: either a probability, or a value the hook returns. */
type StageResult =
	| { kind: "pass"; probability: number }
	| { kind: "stop"; value: { block: true; reason: string; terminate: true } | undefined };

/** Run one stage and apply the failure setting until it runs or a decision is made. */
async function runStage(
	ctx: ExtensionContext,
	toolName: string,
	input: string,
	config: ToolGuardConfig,
	stage: 1 | 2,
	classify: () => Promise<number | undefined>,
	describeFailure: () => string,
): Promise<StageResult> {
	const headed = isHeaded(ctx);
	while (true) {
		if (ctx.signal?.aborted) return { kind: "stop", value: undefined };
		const probability = await classify();
		if (ctx.signal?.aborted) return { kind: "stop", value: undefined };
		if (probability !== undefined) return { kind: "pass", probability };
		const action = headed ? (stage === 1 ? config.stage1Failure : config.stage2Failure) : config.headlessFailure;
		if (action === "warn") {
			warnOnce(ctx, describeFailure());
			return { kind: "stop", value: undefined };
		}
		if (action === "deny" || action === "abort") return { kind: "stop", value: denyCall(ctx) };
		const outcome = await askFailure(ctx, toolName, input, stage);
		if (ctx.signal?.aborted) return { kind: "stop", value: undefined };
		if (outcome === "retry") continue;
		if (outcome === "accept") return { kind: "stop", value: undefined };
		return { kind: "stop", value: denyCall(ctx) };
	}
}

/** Prompt window: the check could not run and the three actions. */
class CheckFailureView implements Component {
	private readonly box = new Box(1, 1);
	private readonly body: Markdown;
	private readonly list: SelectList;
	private readonly status: Text;
	private readonly terminalRows: () => number;
	private readonly requestRender: () => void;
	private readonly done: (decision: "accept" | "deny" | "retry") => void;
	private finished = false;
	private offset = 0;
	private bodyLines: string[] = [];
	private bodyWidth = 0;

	/** Take the viewport keys so the transcript does not scroll behind the window. */
	capturesViewportInput = true;

	constructor(
		toolName: string,
		input: string,
		stage: 1 | 2,
		theme: Theme,
		terminalRows: () => number,
		requestRender: () => void,
		done: (decision: "accept" | "deny" | "retry") => void,
	) {
		this.requestRender = requestRender;
		this.terminalRows = terminalRows;
		this.done = done;

		this.box.addChild(
			new Text(theme.fg("warning", theme.bold(`Tool guard could not run the stage ${stage} policy check`)), 0, 0),
		);
		this.box.addChild(new Text(theme.fg("text", `Tool: ${sanitizeText(toolName).text}`), 0, 1));

		const fence = codeFence(input);
		const code = `${fence}json\n${input}\n${fence}`;
		this.body = new Markdown(code, 0, 1, getMarkdownTheme());
		this.box.addChild(this.body);

		this.list = new SelectList(
			[
				{ value: "deny", label: "Deny", description: "Block the call and stop the run" },
				{ value: "accept", label: "Accept", description: "Run the call as requested" },
				{ value: "retry", label: "Retry check", description: "Run the policy check again" },
			],
			3,
			getSelectListTheme(),
		);
		this.list.onSelect = (item) => this.settle(item.value as "accept" | "deny" | "retry");
		this.list.onCancel = () => this.settle("deny");
		this.box.addChild(this.list);

		this.status = new Text("", 0, 0);
		this.box.addChild(this.status);
		this.box.addChild(
			new Text(
				theme.fg("dim", "up/down move, enter confirms, escape denies, pgup/pgdn scrolls the call"),
				0,
				1,
			),
		);
	}

	private settle(decision: "accept" | "deny" | "retry"): void {
		if (this.finished) return;
		this.finished = true;
		this.done(decision);
	}

	private viewportHeight(): number {
		return viewportBudget(this.terminalRows());
	}

	private paintBody(width: number): void {
		const bodyWidth = Math.max(1, width - 2);
		if (this.bodyLines.length > 0 && this.bodyWidth === bodyWidth) return;
		this.bodyWidth = bodyWidth;
		this.bodyLines = [...this.body.render(bodyWidth)];
	}

	private describeWindow(): string {
		const window = visibleWindow(this.bodyLines.length, this.viewportHeight(), this.offset);
		return scrollIndicator(window.start, window.end, this.bodyLines.length);
	}

	private scroll(delta: number): void {
		this.paintBody(this.bodyWidth === 0 ? 80 : this.bodyWidth + 2);
		this.offset = nextOffset(this.offset, delta, this.bodyLines.length, this.viewportHeight());
		this.status.setText(this.describeWindow());
	}

	render(width: number): readonly string[] {
		this.paintBody(width);
		const viewport = this.viewportHeight();
		const window = visibleWindow(this.bodyLines.length, viewport, this.offset);
		this.offset = window.start;
		this.status.setText(this.describeWindow());

		const lines: string[] = [];
		for (const child of this.box.children) {
			if (child === this.body) {
				for (const line of this.bodyLines.slice(window.start, window.end)) lines.push(` ${line}`);
				continue;
			}
			lines.push(...child.render(width));
		}
		return lines;
	}

	handleInput(data: string): void {
		const page = Math.max(1, this.viewportHeight() - 1);
		if (matchesKey(data, Key.pageUp)) {
			this.scroll(-page);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.scroll(page);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.home)) {
			this.scroll(-Number.MAX_SAFE_INTEGER);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.end)) {
			this.scroll(Number.MAX_SAFE_INTEGER);
			this.requestRender();
			return;
		}
		this.list.handleInput(data);
		if (!this.finished) this.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const delta = wheelDelta(event);
		if (delta !== 0) {
			this.scroll(delta);
			this.requestRender();
			return { handled: true };
		}
		return this.box.handleMouse(event);
	}

	invalidate(): void {
		this.box.invalidate();
		this.bodyLines = [];
	}
}

/** Ask the user what to do when a check could not run. */
async function askFailure(
	ctx: ExtensionContext,
	toolName: string,
	input: string,
	stage: 1 | 2,
): Promise<"accept" | "deny" | "retry"> {
	if (!isHeaded(ctx)) return "deny";
	const decision = await ctx.ui.custom<"accept" | "deny" | "retry">(
		(tui, theme, _keybindings, done) =>
			new CheckFailureView(toolName, input, stage, theme, () => tui.terminal?.rows ?? 30, () => tui.requestRender(), done),
		{ blocked: { kind: "permission", message: "Review a failed policy check" } },
	);
	if (decision === "accept" || decision === "retry") return decision;
	return "deny";
}

export default function registerToolGuard(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		const session = sessionKey(ctx);
		clearPolicyCache(session);
		sessionStates.delete(session);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const session = sessionKey(ctx);
		policyCache.delete(session);
		sessionStates.delete(session);
	});

	pi.on("tool_call", async (event, ctx) => {
		// The checker stays enabled by default. One bad configuration keeps the checker on.
		const session = sessionKey(ctx);
		const config = await loadConfig(session);
		if (!config.toolGuard.enabled) return;

		const policy = await loadPolicy(session);
		const input = sanitizeText(formatToolInput(event.input)).text;
		const threshold = clampThreshold(config.toolGuard.threshold);

		// Stage 1. A missing policy file counts as a stage 1 failure.
		const stage1 = await runStage(
			ctx,
			event.toolName,
			input,
			config.toolGuard,
			1,
			async () =>
				policy === undefined ? undefined : judgeToolCall(ctx, policy, event.toolName, event.input, config.toolGuard),
			() => failureText(ctx, config.toolGuard, event.toolName, policy === undefined),
		);
		if (stage1.kind === "stop") return stage1.value;
		if (stage1.probability < threshold) return;

		// The first check flagged the call. Review it against the transcript before the window opens.
		const transcript = clipTranscript(
			readTranscript(ctx, {
				role: "assistant",
				text: `${event.toolName} ${formatToolInput(event.input)}`,
			}),
		);
		const stage2 = await runStage(
			ctx,
			event.toolName,
			input,
			config.toolGuard,
			2,
			async () =>
				policy === undefined
					? undefined
					: reviewToolCall(ctx, policy, event.toolName, event.input, transcript, config.toolGuard),
			() => failureText(ctx, config.toolGuard, event.toolName, policy === undefined),
		);
		if (stage2.kind === "stop") return stage2.value;
		if (stage2.probability < threshold) return;

		const headed = isHeaded(ctx);
		if (headed ? config.toolGuard.headedFlag === "warn" : config.toolGuard.headlessFlag === "warn") {
			warnOnce(ctx, `Tool guard flagged ${event.toolName} and allowed the call without asking.`);
			return;
		}
		if (headed ? config.toolGuard.headedFlag === "abort" : config.toolGuard.headlessFlag === "abort") {
			return denyCall(ctx);
		}

		const decision = await askUser(ctx, event.toolName, input, stage2.probability);
		if (ctx.signal?.aborted) return;
		if (decision === "accept") return;

		// Stop the run. Queued messages return to the editor.
		return denyCall(ctx);
	});
}
