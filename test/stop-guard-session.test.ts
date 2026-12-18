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

type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>;

function makeHost() {
	const notices: string[] = [];
	const handlers: Record<string, Handler> = {};
	const ctx = {
		hasUI: true,
		ui: {
			notify: (text: string) => {
				notices.push(text);
			},
		},
		modelRegistry: {
			findOfType: () => undefined,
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
	return { notices, settle, sessionStart };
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
