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

const dir = mkdtempSync(join(tmpdir(), "pi-model-fixes-discovery-"));
process.env.PI_CODING_AGENT_DIR = dir;

const discovery = await import("../extensions/model-fixes/classifier-discovery.ts");
const config = await import("../extensions/model-fixes/config.ts");

interface Host {
	start: (event?: unknown, ctx?: unknown) => Promise<unknown>;
	shutdown: (event?: unknown, ctx?: unknown) => Promise<unknown>;
	notices: string[];
	ctx: unknown;
}

function makeHost(options: {
	available?: ReadonlyArray<{ provider: string; id: string }>;
	models?: ReadonlyArray<{ provider: string; id: string }>;
	catalog?: ReadonlyArray<{ provider: string; id: string }>;
	withAvailableOfType?: boolean;
}): Host {
	const host: Host = { start: async () => undefined, shutdown: async () => undefined, notices: [], ctx: undefined };
	const all = options.available ?? options.models ?? [];
	const catalog = options.catalog ?? all;
	const registry = {
		findOfType: (type: string, provider: string, model: string) => {
			if (type !== "classifier") return undefined;
			const found = all.find((one) => one.provider === provider && one.id === model);
			return found ? { ...found, api: "typesafe-system-one" } : undefined;
		},
		...(options.withAvailableOfType === false
			? {}
			: { getAvailableOfType: async (type: string) => (type === "classifier" ? all : []) }),
		getModelsOfType: (type: string) => (type === "classifier" ? catalog : []),
	};
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: {
			notify: (text: string) => {
				host.notices.push(text);
			},
		},
		modelRegistry: registry,
	};
	host.ctx = ctx;
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
			if (event === "session_start") host.start = handler;
			if (event === "session_shutdown") host.shutdown = handler;
		},
	};
	discovery.default(pi as never);
	return host;
}

function resetSettings(value?: unknown): void {
	rmSync(join(dir, "settings.json"), { force: true });
	if (value !== undefined) writeFileSync(join(dir, "settings.json"), JSON.stringify(value));
}

const AVAILABLE = [
	{ provider: "openrouter", id: "~typesafe/jev-latest" },
	{ provider: "openrouter", id: "typesafe/jev-1.14" },
	{ provider: "openrouter", id: "cloudflare/clef" },
	{ provider: "vercel-ai-gateway", id: "typesafe/jev-latest" },
	{ provider: "opencode", id: "jev-1.13" },
	{ provider: "radius", id: "clef" },
];

test("pickClassifier takes jev-latest first", () => {
	const picked = discovery.pickClassifier(AVAILABLE);
	assert.equal(picked.provider, "openrouter");
	assert.equal(picked.id, "~typesafe/jev-latest");
});

test("pickClassifier takes any jev when jev-latest is absent", () => {
	const picked = discovery.pickClassifier([
		{ provider: "openrouter", id: "cloudflare/clef" },
		{ provider: "opencode", id: "jev-1.13" },
	]);
	assert.equal(picked.id, "jev-1.13");
});

test("pickClassifier takes any classifier when no jev exists", () => {
	const picked = discovery.pickClassifier([{ provider: "radius", id: "clef" }]);
	assert.equal(picked.id, "clef");
});

test("pickClassifier returns undefined for an empty list", () => {
	assert.equal(discovery.pickClassifier([]), undefined);
});

test("an empty classifier setting is discovered, saved, and reported", async () => {
	resetSettings();
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 2);
	assert.match(host.notices[0], /Stop guard classifier was empty/);
	assert.match(host.notices[0], /openrouter\/~typesafe\/jev-latest/);
	assert.match(host.notices[1], /Tool guard classifier was empty/);
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.modelFixes.stopGuard.provider, "openrouter");
	assert.equal(stored.modelFixes.stopGuard.model, "~typesafe/jev-latest");
	assert.equal(stored.modelFixes.toolGuard.model, "~typesafe/jev-latest");
});

test("a configured provider is preserved when only the model is empty", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "" },
			toolGuard: { provider: "radius", model: "clef" },
		},
	});
	const host = makeHost({
		available: [
			{ provider: "typesafe", id: "jev-latest" },
			{ provider: "openrouter", id: "~typesafe/jev-latest" },
			{ provider: "radius", id: "clef" },
		],
	});
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 1);
	assert.match(host.notices[0], /openrouter\/~typesafe\/jev-latest/);
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.modelFixes.stopGuard.provider, "openrouter");
	assert.equal(stored.modelFixes.stopGuard.model, "~typesafe/jev-latest");
});

test("a setup that resolves needs no discovery", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "opencode", model: "jev-1.13" },
			toolGuard: { provider: "radius", model: "clef" },
		},
	});
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 0);
});

test("a missing model is replaced for the session only and reported as temporary", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "gone" },
			toolGuard: { provider: "radius", model: "clef" },
		},
	});
	const before = readFileSync(join(dir, "settings.json"), "utf8");
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 1);
	assert.match(host.notices[0], /not found/);
	assert.match(host.notices[0], /\/model-fixes/);
	assert.match(host.notices[0], /openrouter\/~typesafe\/jev-latest/);
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), before);
	const loaded = await config.loadConfig();
	assert.equal(loaded.stopGuard.provider, "openrouter");
	assert.equal(loaded.stopGuard.model, "~typesafe/jev-latest");
	assert.equal(loaded.toolGuard.provider, "radius");
});

test("no decision model at all leaves the value and says so", async () => {
	resetSettings();
	const host = makeHost({ available: [] });
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 2);
	assert.match(host.notices[0], /no decision model/);
	assert.match(host.notices[1], /no decision model/);
	const loaded = await config.loadConfig();
	assert.equal(loaded.stopGuard.provider, "");
	assert.equal(loaded.stopGuard.model, "");
});

test("catalog models without configured auth are not discovered", async () => {
	resetSettings();
	const host = makeHost({ available: [], catalog: AVAILABLE });
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 2);
	assert.match(host.notices[0], /no decision model/);
	assert.match(host.notices[1], /no decision model/);
	const loaded = await config.loadConfig();
	assert.equal(loaded.stopGuard.provider, "");
	assert.equal(loaded.stopGuard.model, "");
	assert.equal(loaded.toolGuard.provider, "");
	assert.equal(loaded.toolGuard.model, "");
});

test("catalog models are used when the available-model method is absent", async () => {
	resetSettings();
	const host = makeHost({ catalog: AVAILABLE, withAvailableOfType: false });
	await host.start({}, host.ctx);
	assert.match(host.notices[0], /Stop guard classifier was empty/);
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.modelFixes.stopGuard.provider, "openrouter");
	assert.equal(stored.modelFixes.stopGuard.model, "~typesafe/jev-latest");
});

test("a disabled guard is left alone", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { enabled: false },
			toolGuard: { enabled: false },
		},
	});
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, host.ctx);
	assert.equal(host.notices.length, 0);
});

test("discovery does not wait the retry window when empty settings can pick a model", async () => {
	resetSettings();
	const host = makeHost({ available: AVAILABLE });
	const started = Date.now();
	await host.start({}, host.ctx);
	assert.ok(Date.now() - started < 1000);
});

test("discovery reloads settings before saving a discovered model", async () => {
	resetSettings();
	const notices: string[] = [];
	const model = { provider: "openrouter", id: "~typesafe/jev-latest" };
	let ready = false;
	setTimeout(() => {
		ready = true;
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({ modelFixes: { stopGuard: { question: "Kept after discovery?" } } }),
		);
	}, 100);
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: (type: string, provider: string, id: string) =>
				ready && type === "classifier" && provider === model.provider && id === model.id
					? { ...model, api: "typesafe-system-one" }
					: undefined,
			getAvailableOfType: async (type: string) => (ready && type === "classifier" ? [model] : []),
			getModelsOfType: (type: string) => (ready && type === "classifier" ? [model] : []),
		},
	};
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, ctx);
	assert.equal(notices.length, 2);
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.modelFixes.stopGuard.question, "Kept after discovery?");
	assert.equal(stored.modelFixes.stopGuard.provider, "openrouter");
	assert.equal(stored.modelFixes.stopGuard.model, model.id);
	assert.equal(stored.modelFixes.toolGuard.model, model.id);
});

test("session_shutdown clears the session classifier override", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "gone" },
			toolGuard: { provider: "radius", model: "clef" },
		},
	});
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, host.ctx);
	assert.equal((await config.loadConfig()).stopGuard.model, "~typesafe/jev-latest");
	await host.shutdown({}, host.ctx);
	assert.equal((await config.loadConfig()).stopGuard.model, "gone");
});

test("discovery waits while provider extensions are still loading", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "~google/gemini-decision-latest" },
			toolGuard: { provider: "openrouter", model: "~google/gemini-decision-latest" },
		},
	});
	let ready = false;
	setTimeout(() => {
		ready = true;
	}, 300);
	const notices: string[] = [];
	const model = { provider: "openrouter", id: "~google/gemini-decision-latest" };
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: (type: string, provider: string, id: string) =>
				ready && type === "classifier" && provider === model.provider && id === model.id
					? { ...model, api: "typesafe-system-one" }
					: undefined,
			getAvailableOfType: async (type: string) => (ready && type === "classifier" ? [model] : []),
			getModelsOfType: (type: string) => (ready && type === "classifier" ? [model] : []),
		},
	};
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, ctx);
	assert.equal(notices.length, 0);
});

test("session_shutdown cancels a pending discovery poll", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "missing-model" },
			toolGuard: { enabled: false },
		},
	});
	const host = makeHost({ available: AVAILABLE });
	const notices: string[] = [];
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: () => undefined,
			getAvailableOfType: async () => [],
			getModelsOfType: () => [],
		},
	};
	const started = Date.now();
	const pending = host.start({}, ctx);
	setTimeout(() => {
		void host.shutdown({}, ctx);
	}, 50);
	await pending;
	assert.ok(Date.now() - started < 1000);
	assert.equal(notices.length, 0);
});

test("a new session_start cancels the earlier poll and uses the new context", async () => {
	resetSettings();
	const notices: string[] = [];
	const model = { provider: "openrouter", id: "~typesafe/jev-latest" };
	const staleCtx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: () => undefined,
			getAvailableOfType: async () => [],
			getModelsOfType: () => [],
		},
	};
	const freshCtx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: (type: string, provider: string, id: string) =>
				type === "classifier" && provider === model.provider && id === model.id
					? { ...model, api: "typesafe-system-one" }
					: undefined,
			getAvailableOfType: async (type: string) => (type === "classifier" ? [model] : []),
			getModelsOfType: (type: string) => (type === "classifier" ? [model] : []),
		},
	};
	const host = makeHost({ available: AVAILABLE });
	const started = Date.now();
	const first = host.start({}, staleCtx);
	await new Promise((resolve) => setTimeout(resolve, 50));
	const second = host.start({}, freshCtx);
	await Promise.all([first, second]);
	assert.ok(Date.now() - started < 1000);
	assert.equal(notices.length, 2);
	assert.ok(notices.every((line) => line.includes("~typesafe/jev-latest")));
});

test("discovery keeps a model saved during the poll and skips a disabled guard", async () => {
	resetSettings();
	const notices: string[] = [];
	const model = { provider: "openrouter", id: "~typesafe/jev-latest" };
	let ready = false;
	setTimeout(() => {
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				modelFixes: {
					stopGuard: { provider: "openrouter", model: "configured-model" },
					toolGuard: { enabled: false },
				},
			}),
		);
		ready = true;
	}, 100);
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: (type: string, provider: string, id: string) =>
				ready && type === "classifier" && provider === model.provider && id === model.id
					? { ...model, api: "typesafe-system-one" }
					: undefined,
			getAvailableOfType: async (type: string) => (ready && type === "classifier" ? [model] : []),
			getModelsOfType: (type: string) => (ready && type === "classifier" ? [model] : []),
		},
	};
	const host = makeHost({ available: AVAILABLE });
	await host.start({}, ctx);
	assert.equal(notices.length, 0);
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.modelFixes.stopGuard.model, "configured-model");
	assert.equal(stored.modelFixes.toolGuard.enabled, false);
});

test("a failed discovery save uses a session override instead of claiming a save", async () => {
	resetSettings();
	const broken = "{ not json";
	writeFileSync(join(dir, "settings.json"), broken);
	config.clearClassifierOverrides();
	const host = makeHost({ available: AVAILABLE });
	try {
		await host.start({}, host.ctx);
		assert.ok(host.notices.some((line) => line.includes("were not saved")));
		assert.ok(!host.notices.some((line) => line.includes("Set it to")));
		const loaded = await config.loadConfig();
		assert.equal(loaded.stopGuard.provider, "openrouter");
		assert.equal(loaded.stopGuard.model, "~typesafe/jev-latest");
		assert.equal(loaded.toolGuard.model, "~typesafe/jev-latest");
		assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), broken);
	} finally {
		config.clearClassifierOverrides();
	}
});

function abortAfterChecks(count: number): AbortSignal {
	let checks = 0;
	return {
		get aborted() {
			checks += 1;
			return checks >= count;
		},
	} as AbortSignal;
}

test("discovery does not notify after an abort during the save", async () => {
	resetSettings();
	const notices: string[] = [];
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: () => undefined,
			getAvailableOfType: async () => AVAILABLE,
			getModelsOfType: () => AVAILABLE,
		},
	};
	await discovery.discoverClassifiers(ctx as never, abortAfterChecks(8));
	assert.equal(notices.length, 0);
});

test("discovery does not leak an override when the session aborts during a failed save", async () => {
	resetSettings("{ not json");
	config.clearClassifierOverrides();
	const notices: string[] = [];
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: { notify: (text: string) => notices.push(text) },
		modelRegistry: {
			findOfType: () => undefined,
			getAvailableOfType: async () => AVAILABLE,
			getModelsOfType: () => AVAILABLE,
		},
	};
	try {
		await discovery.discoverClassifiers(ctx as never, abortAfterChecks(8));
		assert.equal(notices.length, 0);
		const loaded = await config.loadConfig();
		assert.equal(loaded.stopGuard.provider, "");
		assert.equal(loaded.toolGuard.provider, "");
	} finally {
		config.clearClassifierOverrides();
	}
});
