import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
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

const dir = mkdtempSync(join(tmpdir(), "pi-model-fixes-stop-guard-"));
process.env.PI_CODING_AGENT_DIR = dir;
writeFileSync(
	join(dir, "settings.json"),
	JSON.stringify({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest" },
		},
	}),
);

const stop = await import("../extensions/model-fixes/stop-guard.ts");
const config = await import("../extensions/model-fixes/config.ts");

type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>;

function makeHost(
	options: {
		sessionId?: string;
		classifier?: boolean;
		probability?: number;
		classify?: (callOptions?: { signal?: AbortSignal }) => Promise<unknown>;
	} = {},
) {
	const notices: string[] = [];
	const handlers: Record<string, Handler> = {};
	const ctx = {
		hasUI: true,
		ui: {
			notify: (text: string) => {
				notices.push(text);
			},
		},
		sessionManager: options.sessionId ? { getSessionId: () => options.sessionId } : undefined,
		modelRegistry: {
			findOfType: () =>
				options.classifier
					? { id: "~typesafe/jev-latest", provider: "openrouter", api: "typesafe-system-one" }
					: undefined,
			classify: async (
				_model: unknown,
				_request: unknown,
				callOptions?: { signal?: AbortSignal },
			) => {
				if (options.classify) return options.classify(callOptions);
				return {
					stopReason: "stop",
					answers: { intentional_stop: { type: "bool", probability: options.probability ?? 0.9 } },
				};
			},
		},
	};
	const pi = {
		on: (event: string, handler: Handler) => {
			handlers[event] = handler;
		},
	};
	stop.default(pi as never);
	const settle = () =>
		handlers.agent_before_settle(
			{
				entries: [],
				context: {
					llmMessages: [
						{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Let me check the file." }] },
					],
				},
			},
			ctx,
		);
	const sessionStart = () => handlers.session_start({}, ctx);
	const sessionShutdown = () => handlers.session_shutdown({}, ctx);
	return { notices, settle, sessionStart, sessionShutdown, ctx };
}

test("session_start resets the missing-classifier warning", async () => {
	const host = makeHost();
	await host.sessionStart();
	await host.settle();
	await host.settle();
	assert.equal(host.notices.length, 1);
	assert.ok(host.notices[0].includes("~typesafe/jev-latest"));
	await host.sessionStart();
	await host.settle();
	assert.equal(host.notices.length, 2);
});

test("judgeStop aborts a stalled classifier request after the timeout", async () => {
	let aborted = false;
	const host = makeHost({
		classifier: true,
		classify: (callOptions) =>
			new Promise((_resolve, reject) => {
				callOptions?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						reject(new Error("aborted"));
					},
					{ once: true },
				);
			}),
	});
	const loaded = await config.loadConfig();
	const started = Date.now();
	const result = await stop.judgeStop(host.ctx as never, "Let me check the file.", {
		...loaded.stopGuard,
		timeoutMs: 20,
	});
	assert.equal(result, undefined);
	assert.equal(aborted, true);
	assert.ok(Date.now() - started < 1000);
});

test("judgeStop returns on timeout when the classifier ignores the signal", async () => {
	const host = makeHost({
		classifier: true,
		classify: () => new Promise(() => {}),
	});
	const loaded = await config.loadConfig();
	const started = Date.now();
	const result = await stop.judgeStop(host.ctx as never, "Let me check the file.", {
		...loaded.stopGuard,
		timeoutMs: 20,
	});
	assert.equal(result, undefined);
	assert.ok(Date.now() - started < 1000);
});

test("judgeStop links the context signal to the classifier signal", async () => {
	let seenSignal: AbortSignal | undefined;
	const host = makeHost({
		classifier: true,
		classify: (callOptions) => {
			seenSignal = callOptions?.signal;
			return new Promise(() => {});
		},
	});
	const external = new AbortController();
	(host.ctx as { signal?: AbortSignal }).signal = external.signal;
	const loaded = await config.loadConfig();
	const pending = stop.judgeStop(host.ctx as never, "Let me check the file.", {
		...loaded.stopGuard,
		timeoutMs: 5000,
	});
	setTimeout(() => external.abort(), 10);
	const result = await pending;
	assert.equal(result, undefined);
	assert.equal(seenSignal?.aborted, true);
});

test("session_shutdown clears the session warning state", async () => {
	const host = makeHost({ sessionId: "stop-shutdown" });
	await host.settle();
	await host.settle();
	assert.equal(host.notices.length, 1);
	await host.sessionShutdown();
	await host.settle();
	assert.equal(host.notices.length, 2);
});

test("judgeStop bails before classify on an aborted signal", async () => {
	let calls = 0;
	const host = makeHost({
		classifier: true,
		classify: () => {
			calls += 1;
			return Promise.resolve({ stopReason: "stop", answers: {} });
		},
	});
	const controller = new AbortController();
	controller.abort();
	(host.ctx as { signal?: AbortSignal }).signal = controller.signal;
	const loaded = await config.loadConfig();
	const result = await stop.judgeStop(host.ctx as never, "Let me check the file.", loaded.stopGuard);
	assert.equal(result, undefined);
	assert.equal(calls, 0);
});

test("two sessions keep separate warnings", async () => {
	const a = makeHost({ sessionId: "stop-warn-a" });
	const b = makeHost({ sessionId: "stop-warn-b" });
	await a.sessionStart();
	await b.sessionStart();
	await a.settle();
	await a.settle();
	assert.equal(a.notices.length, 1);
	await b.settle();
	await b.settle();
	assert.equal(b.notices.length, 1);
	await b.sessionStart();
	await b.settle();
	assert.equal(b.notices.length, 2);
	await a.settle();
	assert.equal(a.notices.length, 1);
});

test("two sessions keep separate continuation counts", async () => {
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			modelFixes: {
				stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest", maxContinuations: 1 },
			},
		}),
	);
	try {
		const a = makeHost({ sessionId: "stop-cont-a", classifier: true, probability: 0.1 });
		const b = makeHost({ sessionId: "stop-cont-b", classifier: true, probability: 0.1 });
		await a.sessionStart();
		await b.sessionStart();
		const firstA = (await a.settle()) as { continue?: boolean } | undefined;
		assert.equal(firstA?.continue, true);
		assert.equal(await a.settle(), undefined);
		const firstB = (await b.settle()) as { continue?: boolean } | undefined;
		assert.equal(firstB?.continue, true);
		assert.equal(await b.settle(), undefined);
	} finally {
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				modelFixes: { stopGuard: { provider: "openrouter", model: "~typesafe/jev-latest" } },
			}),
		);
	}
});
