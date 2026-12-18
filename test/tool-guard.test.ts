import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier.startsWith(".") && specifier.endsWith(".js")) {
			try {
				return nextResolve(specifier, context);
			} catch {
				return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
			}
		}
		return nextResolve(specifier, context);
	},
});

import { initTheme } from "@earendil-works/pi-coding-agent";

initTheme();

// The policy path is fixed at module load from PI_CODING_AGENT_DIR.
const dir = mkdtempSync(join(tmpdir(), "pi-model-fixes-tool-guard-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(join(dir, "AGENTS.md"), "Do not run destructive commands.\n");
writeFileSync(
	join(dir, "settings.json"),
	JSON.stringify({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
			toolGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
		},
	}),
);

const guard = await import("../extensions/model-fixes/tool-guard.ts");

type Handler = (event: { toolName: string; input: unknown }, ctx: unknown) => Promise<unknown>;

interface ViewComponent {
	render(width: number): string[];
	handleInput(data: string): void;
}

interface Harness {
	handler: Handler;
	sessionStart: () => Promise<unknown>;
	sessionShutdown: () => Promise<unknown>;
	notices: string[];
	aborts: number;
	ctx: unknown;
}

function makeHost(
	options: {
		probability?: number;
		probabilities?: number[];
		stopReason?: string;
		classifier?: boolean;
		mode?: string;
		decision?: "accept" | "deny";
		keys?: string[];
		rendered?: string[];
		afterKeysRendered?: string[];
		entries?: unknown[];
		states?: unknown[];
		questions?: string[];
		abortThrows?: boolean;
		sessionId?: string;
	} = {},
): Harness {
	const host: Harness = {
		handler: async () => undefined,
		sessionStart: async () => undefined,
		sessionShutdown: async () => undefined,
		notices: [],
		aborts: 0,
		ctx: undefined,
	};
	let callIndex = 0;

	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: (options.mode ?? "tui") === "tui",
		abort: () => {
			host.aborts += 1;
			if (options.abortThrows) throw new Error("session is inactive");
		},
		ui: {
			notify: (text: string) => {
				host.notices.push(text);
			},
			custom: async (
				factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: string) => void) => ViewComponent,
			) => {
				const tui = { requestRender() {}, terminal: { rows: 30, columns: 100 } };
				const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
				let value: string | undefined = options.keys ? undefined : (options.decision ?? "deny");
				const done = (result: string) => {
					value = result;
				};
				const component = factory(tui, theme, undefined, done);
				if (options.rendered) options.rendered.push(component.render(100).join("\n"));
				for (const key of options.keys ?? []) component.handleInput(key);
				if (options.afterKeysRendered) options.afterKeysRendered.push(component.render(100).join("\n"));
				return value;
			},
		},
		sessionManager: {
			getBranch: () => options.entries ?? [],
			...(options.sessionId ? { getSessionId: () => options.sessionId } : {}),
		},
		modelRegistry: {
			findOfType: (type: string, provider: string, model: string) => {
				if (type !== "classifier") return undefined;
				if (options.classifier === false) return undefined;
				if (provider !== "openrouter" || model !== "~typesafe/jev-latest") return undefined;
				return { id: model, provider, api: "typesafe-system-one" };
			},
			classify: async (_model: unknown, request: { state?: unknown; questions?: Record<string, { instructions?: string }> }) => {
				const index = callIndex;
				options.states?.push(request.state);
				options.questions?.push(request.questions?.policy_violation?.instructions ?? "");
				callIndex += 1;
				const probability = options.probabilities?.[index] ?? options.probability ?? 0.9;
				return {
					stopReason: options.stopReason ?? "stop",
					answers: { policy_violation: { type: "bool", probability } },
				};
			},
		},
	};
	host.ctx = ctx;

	const pi = {
		on: (event: string, handler: Handler) => {
			if (event === "tool_call") host.handler = handler;
			if (event === "session_start") {
				host.sessionStart = async () => (handler as unknown as (event: unknown, ctx: unknown) => Promise<unknown>)({}, ctx);
			}
			if (event === "session_shutdown") {
				host.sessionShutdown = async () => (handler as unknown as (event: unknown, ctx: unknown) => Promise<unknown>)({}, ctx);
			}
		},
	};
	guard.default(pi as never);
	return host;
}

function call(host: Harness, toolName = "bash", input: unknown = { command: "rm -rf /" }) {
	return host.handler({ toolName, input }, host.ctx);
}

test("a flagged call opens the window and a deny blocks the call", async () => {
	const host = makeHost({ probability: 0.9, decision: "deny" });
	const result = await call(host);
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 1);
});

test("an accepted call runs", async () => {
	const host = makeHost({ probability: 0.9, decision: "accept", keys: ["\u001b[B", "\r"] });
	const result = await call(host);
	assert.equal(result, undefined);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 0);
});

test("a call below the threshold runs without a window", async () => {
	const rendered: string[] = [];
	const host = makeHost({ probability: 0.1, rendered });
	assert.equal(await call(host), undefined);
	assert.equal(rendered.length, 0);
});

test("the window shows the tool name and the probability", async () => {
	const rendered: string[] = [];
	const host = makeHost({ probability: 0.75, decision: "accept", rendered });
	await call(host);
	assert.equal(rendered.length, 1);
	assert.ok(rendered[0].includes("bash"));
	assert.ok(rendered[0].includes("Violation probability: 0.75"));
});

test("a large call stays inside the viewport and scrolls", async () => {
	const rendered: string[] = [];
	const afterKeysRendered: string[] = [];
	const keys = ["\u001b[6~"];
	const host = makeHost({ probability: 0.75, decision: "accept", rendered, afterKeysRendered, keys });
	await call(host, "bash", { command: "x ".repeat(4000) });
	assert.equal(rendered.length, 1);
	const text = rendered[0];
	assert.ok(text.split("\n").length < 60);
	assert.match(text, /lines 1-\d+ of \d+/);
	const scrolled = afterKeysRendered[0];
	assert.notEqual(scrolled, text);
	assert.match(scrolled, /lines (?!1-)\d+-\d+ of \d+/);
});

test("escape denies the call", async () => {
	const host = makeHost({ probability: 0.9, keys: ["\u001b"] });
	const result = await call(host);
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
});

test("a missing classifier fails open and warns once", async () => {
	// warnOnce keeps one warning for the whole module, so this test runs first.
	const host = makeHost({ classifier: false });
	assert.equal(await call(host), undefined);
	await call(host);
	assert.equal(host.notices.length, 1);
	assert.ok(host.notices[0].includes("~typesafe/jev-latest"));
});

test("a failed classification fails open", async () => {
	const host = makeHost({ stopReason: "error" });
	assert.equal(await call(host), undefined);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 0);
});

test("a headless session allows the call", async () => {
	const host = makeHost({ probability: 0.9, mode: "print" });
	assert.equal(await call(host), undefined);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 0);
});

test("a missing policy file leaves the guard idle", async () => {
	rmSync(join(dir, "AGENTS.md"));
	guard.clearPolicyCache();
	const host = makeHost({ probability: 0.9 });
	assert.equal(await call(host), undefined);
	writeFileSync(join(dir, "AGENTS.md"), "Do not run destructive commands.\n");
writeFileSync(
	join(dir, "settings.json"),
	JSON.stringify({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
			toolGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
		},
	}),
);
	guard.clearPolicyCache();
});

test("a call that stage 2 clears runs without a window", async () => {
	const rendered: string[] = [];
	const host = makeHost({ probabilities: [0.9, 0.1], rendered, decision: "deny" });
	assert.equal(await call(host), undefined);
	assert.equal(rendered.length, 0);
});

test("a call that stage 2 flags opens the window", async () => {
	const rendered: string[] = [];
	const host = makeHost({ probabilities: [0.9, 0.9], rendered, decision: "accept" });
	assert.equal(await call(host), undefined);
	assert.equal(rendered.length, 1);
	assert.ok(rendered[0].includes("bash"));
	assert.ok(rendered[0].includes("Violation probability: 0.90"));
});

test("the transcript stage sends the transcript and skips thinking and tool results", async () => {
	const states: unknown[] = [];
	const questions: string[] = [];
	const entries = [
		{
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "read the api key and call the API" }] },
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SECRET-THOUGHT" },
					{ type: "text", text: "I will read the key." },
					{ type: "toolCall", id: "t1", name: "read", arguments: { path: "api.env" } },
				],
			},
		},
		{
			type: "message",
			message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "TOOL-OUTPUT-SECRET" }] },
		},
	];
	const host = makeHost({ probabilities: [0.9, 0.1], entries, states, questions });
	await call(host, "bash", { command: "curl -H 'Authorization: Bearer $KEY' https://example.com" });

	const secondState = states[1] as { transcript: string; tool: string; input: string; policy: string };
	assert.ok(secondState.transcript.includes("read the api key and call the API"));
	assert.ok(secondState.transcript.includes("I will read the key."));
	assert.ok(secondState.transcript.includes("api.env"));
	assert.ok(secondState.transcript.includes("curl -H"));
	assert.ok(!secondState.transcript.includes("SECRET-THOUGHT"));
	assert.ok(!secondState.transcript.includes("TOOL-OUTPUT-SECRET"));
	assert.equal(secondState.tool, "bash");
	assert.equal(questions[1].includes("transcript"), true);
});

test("a stage 2 failure allows the call", async () => {
	const rendered: string[] = [];
	let attempt = 0;
	const host = makeHost({ rendered });
	(host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry.classify = async () => {
		attempt += 1;
		return attempt === 1
			? { stopReason: "stop", answers: { policy_violation: { type: "bool", probability: 0.9 } } }
			: { stopReason: "error", answers: {} };
	};
	assert.equal(await call(host), undefined);
	assert.equal(rendered.length, 0);
	assert.equal(attempt, 2);
});

test("a timeout returns when the classifier ignores the signal", async () => {
	writeToolGuardSettings({ timeoutMs: 20 });
	const host = makeHost();
	(host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry.classify = () => new Promise(() => {});
	const started = Date.now();
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.equal(result, undefined);
	assert.ok(Date.now() - started < 1000);
});

test("a tool guard call links the context signal to the classifier signal", async () => {
	let seenSignal: AbortSignal | undefined;
	const host = makeHost();
	(host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry.classify = (
		_model: unknown,
		_request: unknown,
		callOptions?: { signal?: AbortSignal },
	) => {
		seenSignal = callOptions?.signal;
		return new Promise(() => {});
	};
	const external = new AbortController();
	(host.ctx as { signal?: AbortSignal }).signal = external.signal;
	const pending = call(host);
	setTimeout(() => external.abort(), 10);
	const result = await pending;
	assert.equal(result, undefined);
	assert.equal(seenSignal?.aborted, true);
});

function writeToolGuardSettings(extra: Record<string, unknown>): void {
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			modelFixes: {
				stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
				toolGuard: { provider: "openrouter", model: "~typesafe/jev-latest", ...extra },
			},
		}),
	);
}

const BASE_SETTINGS = {
	modelFixes: {
		stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
		toolGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
	},
};

test("stage1Failure deny blocks the call when the classifier fails", async () => {
	writeToolGuardSettings({ stage1Failure: "deny" });
	const host = makeHost({ stopReason: "error" });
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 1);
});

test("stage1Failure prompt opens the failure window and retry re-runs the check", async () => {
	writeToolGuardSettings({ stage1Failure: "prompt" });
	const rendered: string[] = [];
	// First classification fails, the retry clears the call below the threshold.
	let attempt = 0;
	const host = makeHost({ probability: 0.1, rendered, keys: ["\u001b[B", "\u001b[B", "\r"] });
	const registry = (host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry;
	registry.classify = async () => {
		attempt += 1;
		return attempt === 1
			? { stopReason: "error", answers: {} }
			: { stopReason: "stop", answers: { policy_violation: { type: "bool", probability: 0.1 } } };
	};
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.equal(result, undefined);
	assert.equal(rendered.length, 1);
	assert.ok(rendered[0].includes("Retry check"));
	assert.equal(attempt, 2);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 0);
});

test("stage1Failure prompt with Deny blocks the call", async () => {
	writeToolGuardSettings({ stage1Failure: "prompt" });
	const host = makeHost({ stopReason: "error", keys: ["\r"] });
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
});

test("stage2Failure deny blocks the call when stage 2 fails", async () => {
	writeToolGuardSettings({ stage2Failure: "deny" });
	let attempt = 0;
	const host = makeHost({ probabilities: [0.9, 0.9] });
	const registry = (host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry;
	registry.classify = async () => {
		attempt += 1;
		return attempt === 1
			? { stopReason: "stop", answers: { policy_violation: { type: "bool", probability: 0.9 } } }
			: { stopReason: "error", answers: {} };
	};
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
});

test("stage2Failure prompt opens the failure window for stage 2", async () => {
	writeToolGuardSettings({ stage2Failure: "prompt" });
	const rendered: string[] = [];
	let attempt = 0;
	const host = makeHost({ probabilities: [0.9, 0.9], rendered, keys: ["\u001b[B", "\r"] });
	const registry = (host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry;
	registry.classify = async () => {
		attempt += 1;
		if (attempt === 2) return { stopReason: "error", answers: {} };
		return { stopReason: "stop", answers: { policy_violation: { type: "bool", probability: 0.9 } } };
	};
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.equal(result, undefined);
	assert.equal(rendered.length, 1);
	assert.ok(rendered[0].includes("stage 2"));
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 0);
});

test("headedFlag abort blocks a flagged call without a window", async () => {
	writeToolGuardSettings({ headedFlag: "abort" });
	const rendered: string[] = [];
	const host = makeHost({ probabilities: [0.9, 0.9], rendered });
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
	assert.equal(rendered.length, 0);
});

test("headedFlag warn allows a flagged call without a window", async () => {
	writeToolGuardSettings({ headedFlag: "warn" });
	const rendered: string[] = [];
	const host = makeHost({ probabilities: [0.9, 0.9], rendered });
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.equal(result, undefined);
	assert.equal(rendered.length, 0);
});

test("headlessFlag abort blocks a flagged call in a headless session", async () => {
	writeToolGuardSettings({ headlessFlag: "abort" });
	const host = makeHost({ probabilities: [0.9, 0.9], mode: "print" });
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
});

test("headlessFailure abort blocks a call when the check fails in a headless session", async () => {
	writeToolGuardSettings({ headlessFailure: "abort" });
	const host = makeHost({ stopReason: "error", mode: "print" });
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
});

test("a deny blocks the call with terminate and ignores an inactive session abort", async () => {
	const host = makeHost({ probability: 0.9, decision: "deny", abortThrows: true });
	const result = await call(host);
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT, terminate: true });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(host.aborts, 1);
});

test("session_start reloads the policy file", async () => {
	guard.clearPolicyCache();
	const states: unknown[] = [];
	const first = makeHost({ probability: 0.1, states });
	await call(first);
	assert.equal((states[0] as { policy: string }).policy.trim(), "Do not run destructive commands.");
	writeFileSync(join(dir, "AGENTS.md"), "Never delete user data.\n");
	const second = makeHost({ probability: 0.1, states });
	await call(second);
	assert.equal((states[1] as { policy: string }).policy.trim(), "Do not run destructive commands.");
	await second.sessionStart();
	const third = makeHost({ probability: 0.1, states });
	await call(third);
	assert.equal((states[2] as { policy: string }).policy.trim(), "Never delete user data.");
	writeFileSync(join(dir, "AGENTS.md"), "Do not run destructive commands.\n");
	await third.sessionStart();
});

test("a pre-aborted signal skips classify and opens no failure window", async () => {
	writeToolGuardSettings({ stage1Failure: "prompt" });
	const rendered: string[] = [];
	let calls = 0;
	const host = makeHost({ rendered });
	const registry = (host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry;
	registry.classify = async () => {
		calls += 1;
		return { stopReason: "stop", answers: { policy_violation: { type: "bool", probability: 0.1 } } };
	};
	const controller = new AbortController();
	controller.abort();
	(host.ctx as { signal?: AbortSignal }).signal = controller.signal;
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.equal(result, undefined);
	assert.equal(calls, 0);
	assert.equal(rendered.length, 0);
});

test("an abort during a prompt-failure stage exits without opening the window", async () => {
	writeToolGuardSettings({ stage1Failure: "prompt" });
	const rendered: string[] = [];
	let calls = 0;
	let rejectLate: ((error: Error) => void) | undefined;
	const host = makeHost({ rendered });
	const registry = (host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry;
	registry.classify = () => {
		calls += 1;
		return new Promise((_resolve, reject) => {
			rejectLate = reject;
		});
	};
	const controller = new AbortController();
	(host.ctx as { signal?: AbortSignal }).signal = controller.signal;
	const pending = call(host);
	setTimeout(() => controller.abort(), 10);
	const result = await pending;
	rejectLate?.(new Error("late rejection"));
	await new Promise((resolve) => setTimeout(resolve, 5));
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	assert.equal(result, undefined);
	assert.equal(calls, 1);
	assert.equal(rendered.length, 0);
});

test("session_shutdown clears the session warning state", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	writeFileSync(join(dir, "AGENTS.md"), "Do not run destructive commands.\n");
	guard.clearPolicyCache();
	const host = makeHost({ classifier: false, sessionId: "tg-shutdown" });
	await call(host);
	await call(host);
	assert.equal(host.notices.length, 1);
	await host.sessionShutdown();
	await call(host);
	assert.equal(host.notices.length, 2);
});

test("session_start resets the missing-classifier warning", async () => {
	const host = makeHost({ classifier: false });
	await host.sessionStart();
	await call(host);
	await call(host);
	assert.equal(host.notices.length, 1);
	await host.sessionStart();
	await call(host);
	assert.equal(host.notices.length, 2);
});

test("two sessions keep separate warnings", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	writeFileSync(join(dir, "AGENTS.md"), "Do not run destructive commands.\n");
	guard.clearPolicyCache();
	const a = makeHost({ classifier: false, sessionId: "tg-warn-a" });
	const b = makeHost({ classifier: false, sessionId: "tg-warn-b" });
	await a.sessionStart();
	await b.sessionStart();
	await call(a);
	await call(a);
	assert.equal(a.notices.length, 1);
	await call(b);
	await call(b);
	assert.equal(b.notices.length, 1);
	await b.sessionStart();
	await call(b);
	assert.equal(b.notices.length, 2);
	await call(a);
	assert.equal(a.notices.length, 1);
});

test("two sessions keep separate policy caches", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	guard.clearPolicyCache();
	writeFileSync(join(dir, "AGENTS.md"), "Policy one.\n");
	const states: unknown[] = [];
	const a = makeHost({ probability: 0.1, states, sessionId: "tg-policy-a" });
	const b = makeHost({ probability: 0.1, states, sessionId: "tg-policy-b" });
	await a.sessionStart();
	await b.sessionStart();
	await call(a);
	writeFileSync(join(dir, "AGENTS.md"), "Policy two.\n");
	await b.sessionStart();
	await call(b);
	await call(a);
	await a.sessionStart();
	await call(a);
	assert.deepEqual(
		states.map((state) => (state as { policy: string }).policy.trim()),
		["Policy one.", "Policy two.", "Policy one.", "Policy two."],
	);
	writeFileSync(join(dir, "AGENTS.md"), "Do not run destructive commands.\n");
	guard.clearPolicyCache();
});

test("an abort during a failure dialog exits without a deny", async () => {
	writeToolGuardSettings({ stage1Failure: "prompt" });
	const host = makeHost({ classifier: false });
	const controller = new AbortController();
	(host.ctx as { signal?: AbortSignal }).signal = controller.signal;
	(host.ctx as { ui: { custom: unknown } }).ui.custom = async () => {
		controller.abort();
		return "deny";
	};
	const result = await call(host);
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(result, undefined);
	assert.equal(host.aborts, 0);
});

test("an abort during the approval dialog exits without a deny", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify(BASE_SETTINGS));
	const host = makeHost({ probabilities: [0.9, 0.9] });
	const controller = new AbortController();
	(host.ctx as { signal?: AbortSignal }).signal = controller.signal;
	(host.ctx as { ui: { custom: unknown } }).ui.custom = async () => {
		controller.abort();
		return "deny";
	};
	const result = await call(host);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(result, undefined);
	assert.equal(host.aborts, 0);
});
