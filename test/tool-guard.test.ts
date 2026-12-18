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
		entries?: unknown[];
		states?: unknown[];
		questions?: string[];
	} = {},
): Harness {
	const host: Harness = { handler: async () => undefined, notices: [], aborts: 0, ctx: undefined };
	let callIndex = 0;

	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: (options.mode ?? "tui") === "tui",
		abort: () => {
			host.aborts += 1;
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
				return value;
			},
		},
		sessionManager: {
			getBranch: () => options.entries ?? [],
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
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT });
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
	const keys = ["\u001b[6~"];
	const host = makeHost({ probability: 0.75, decision: "accept", rendered, keys });
	await call(host, "bash", { command: "x ".repeat(4000) });
	assert.equal(rendered.length, 1);
	const text = rendered[0];
	assert.ok(text.split("\n").length < 60);
	assert.match(text, /lines 1-\d+ of \d+/);
});

test("escape denies the call", async () => {
	const host = makeHost({ probability: 0.9, keys: ["\u001b"] });
	const result = await call(host);
	assert.deepEqual(result, { block: true, reason: guard.DENIED_TEXT });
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
	const host = makeHost({ probabilities: [0.9, undefined as unknown as number], rendered });
	// An undefined probability makes the answer shape invalid.
	(host.ctx as { modelRegistry: { classify: unknown } }).modelRegistry.classify = async () => ({
		stopReason: "error",
		answers: {},
	});
	assert.equal(await call(host), undefined);
	assert.equal(rendered.length, 0);
});
