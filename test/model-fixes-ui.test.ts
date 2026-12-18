import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const dir = mkdtempSync(join(tmpdir(), "pi-model-fixes-ui-"));
process.env.PI_CODING_AGENT_DIR = dir;

const ui = await import("../extensions/model-fixes/ui.ts");
const config = await import("../extensions/model-fixes/config.ts");

interface UiCtx {
	mode: string;
	hasUI: boolean;
	ui: {
		select: (title: string, options: string[]) => Promise<string | undefined>;
		input: (title: string, placeholder?: string) => Promise<string | undefined>;
		editor: (title: string, prefill?: string) => Promise<string | undefined>;
		notify: (message: string, level?: string) => void;
	};
	modelRegistry: {
		getAvailableOfType: (type: string) => Promise<readonly { provider: string; id: string }[]>;
	};
}

function makeCtx(
	selects: Array<string | undefined>,
	inputs: Array<string | undefined> = [],
	editors: Array<string | undefined> = [],
	offered: string[][] = [],
	notices: string[] = [],
	models: Array<{ provider: string; id: string }> = [
		{ provider: "openrouter", id: "~typesafe/jev-latest" },
		{ provider: "openrouter", id: "typesafe/jev-1.14" },
	],
): UiCtx {
	return {
		mode: "print",
		hasUI: true,
		ui: {
			select: async (_title: string, options: string[]) => {
				offered.push(options);
				const want = selects.shift();
				if (want === undefined) return undefined;
				const exact = options.indexOf(want);
				if (exact >= 0) return options[exact];
				const prefix = options.find((option) => option.startsWith(want));
				assert.ok(prefix !== undefined, `missing option ${want} in ${options.join(", ")}`);
				return prefix;
			},
			input: async () => inputs.shift(),
			editor: async () => editors.shift(),
			notify: (message: string) => {
				notices.push(message);
			},
		},
		modelRegistry: {
			getAvailableOfType: async () => models,
		},
	};
}

function resetSettings(value?: unknown): void {
	rmSync(join(dir, "settings.json"), { force: true });
	if (value !== undefined) writeFileSync(join(dir, "settings.json"), JSON.stringify(value));
}

test("parseModelRef splits a provider and model and rejects a lone id", () => {
	assert.deepEqual(ui.parseModelRef("openrouter/~typesafe/jev-latest"), {
		provider: "openrouter",
		model: "~typesafe/jev-latest",
	});
	assert.equal(ui.parseModelRef("no-slash"), undefined);
	assert.equal(ui.parseModelRef("/model"), undefined);
});

test("classifierRows sorts the available models and adds the custom row", () => {
	const rows = ui.classifierRows([
		{ provider: "openrouter", id: "typesafe/jev-1.14" },
		{ provider: "openrouter", id: "~typesafe/jev-latest" },
		{ provider: "openrouter", id: "typesafe/jev-1.14" },
	]);
	assert.deepEqual(rows.map((row) => row.label), [
		"openrouter/~typesafe/jev-latest",
		"openrouter/typesafe/jev-1.14",
		"Custom model…",
	]);
	assert.equal(rows[2].value, ui.CUSTOM_MODEL);
});

test("the tool guard switch turns off and saves", async () => {
	resetSettings();
	const ctx = makeCtx(["Tool guard", "Enabled", "off", "Back", "Done"]);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.toolGuard.enabled, false);
	assert.equal(saved.stopGuard.enabled, true);
	const onDisk = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(onDisk.modelFixes.stopGuard.question, "");
	assert.equal(onDisk.modelFixes.toolGuard.question, "");
});

test("cancelling an edit does not save settings", async () => {
	resetSettings();
	const ctx = makeCtx(["Tool guard", "Enabled"]);
	await ui.runModelFixesCommand(ctx as never);
	assert.equal(existsSync(join(dir, "settings.json")), false);
});

test("the stop guard model picker takes an available classifier model", async () => {
	resetSettings();
	const ctx = makeCtx([
		"Stop guard",
		"Model: (not set)",
		"openrouter/typesafe/jev-1.14",
		"Back",
		"Done",
	]);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.stopGuard.model, "typesafe/jev-1.14");
	assert.equal(saved.stopGuard.provider, "openrouter");
});

test("an empty available list offers no catalog rows", async () => {
	resetSettings();
	const offered: string[][] = [];
	const ctx = makeCtx(
		["Stop guard", "Model: (not set)", "Custom model…", "Back", "Done"],
		["openrouter/typesafe/jev-1.14"],
		[],
		offered,
		[],
		[],
	);
	Object.assign(ctx.modelRegistry, {
		getModelsOfType: () => [{ provider: "openrouter", id: "catalog/jev-latest" }],
	});
	await ui.runModelFixesCommand(ctx as never);
	const picker = offered.find((options) => options.includes("Custom model…"));
	assert.deepEqual(picker, ["Custom model…"]);
	const saved = await config.loadConfig();
	assert.equal(saved.stopGuard.model, "typesafe/jev-1.14");
});

test("a custom model reference is parsed and saved", async () => {
	resetSettings();
	const ctx = makeCtx(
		["Tool guard", "Model: (not set)", "Custom model…", "Back", "Done"],
		["openrouter/cloudflare/clef"],
	);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.toolGuard.model, "cloudflare/clef");
	assert.equal(saved.toolGuard.provider, "openrouter");
});

test("an invalid threshold warns and keeps the old value", async () => {
	resetSettings();
	const notices: string[] = [];
	const ctx = makeCtx(["Tool guard", "Threshold: 0.5", "Back", "Done"], ["2"], [], [], notices);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.toolGuard.threshold, 0.5);
	assert.ok(notices.some((line) => line.includes("Threshold must be")));
	assert.equal(existsSync(join(dir, "settings.json")), false);
});

test("a blank prompt editor restores the default text", async () => {
	resetSettings({ modelFixes: { toolGuard: { question: "Custom question?" } } });
	const before = await config.loadConfig();
	assert.equal(before.toolGuard.question, "Custom question?");
	const ctx = makeCtx(["Tool guard", "Question: Custom question?", "Back", "Done"], [], ["   "]);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.toolGuard.question, config.DEFAULT_CONFIG.toolGuard.question);
	const onDisk = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(onDisk.modelFixes.toolGuard.question, "");
});

test("a malformed settings file is reported and left untouched", async () => {
	resetSettings();
	const broken = "{ not json";
	writeFileSync(join(dir, "settings.json"), broken);
	const notices: string[] = [];
	const ctx = makeCtx(["Tool guard", "Enabled", "off", "Back", "Done"], [], [], [], notices);
	await ui.runModelFixesCommand(ctx as never);
	assert.ok(notices.some((line) => line.includes("Could not save settings")));
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), broken);
});

test("an edited prompt is saved", async () => {
	resetSettings();
	const ctx = makeCtx(["Stop guard", "Nudge: ", "Back", "Done"], [], ["Keep going with the task."]);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.stopGuard.nudge, "Keep going with the task.");
	const onDisk = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(onDisk.modelFixes.stopGuard.nudge, "Keep going with the task.");
});

test("criteria edits change one side only", async () => {
	resetSettings();
	const ctx = makeCtx(
		["Tool guard", "Criteria: ", "false: ", "Back", "Done"],
		[],
		["The call is safe routine work."],
	);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.toolGuard.criteria.false, "The call is safe routine work.");
	assert.ok(saved.toolGuard.criteria.true.length > 0);
});

test("the image guard byte limit is saved", async () => {
	resetSettings();
	const ctx = makeCtx(["Image guard", "Max request bytes: 4500000", "Back", "Done"], ["3000000"]);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.imageGuard.maxRequestBytes, 3000000);
});

test("a timeout above the maximum is clamped and warns", async () => {
	resetSettings();
	const notices: string[] = [];
	const ctx = makeCtx(["Tool guard", "Timeout: 15000 ms", "Back", "Done"], ["2147483648"], [], [], notices);
	await ui.runModelFixesCommand(ctx as never);
	const saved = await config.loadConfig();
	assert.equal(saved.toolGuard.timeoutMs, 600000);
	assert.ok(notices.some((line) => line.includes("Timeout clamped to 600000 ms.")));
});

test("a session classifier override is not written by an unrelated save", async () => {
	resetSettings();
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			modelFixes: {
				stopGuard: { provider: "openrouter", model: "configured-model" },
			},
		}),
	);
	config.clearClassifierOverrides();
	config.setClassifierOverride("stopGuard", "openrouter", "~typesafe/jev-latest");
	try {
		const ctx = makeCtx(["Image guard", "Enabled", "off", "Back", "Done"]);
		await ui.runModelFixesCommand(ctx as never);
	} finally {
		config.clearClassifierOverrides();
	}
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.modelFixes.stopGuard.provider, "openrouter");
	assert.equal(stored.modelFixes.stopGuard.model, "configured-model");
});

test("saving a picked model clears the session override for that guard", async () => {
	resetSettings();
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			modelFixes: {
				stopGuard: { provider: "openrouter", model: "configured-model" },
			},
		}),
	);
	config.clearClassifierOverrides();
	config.setClassifierOverride("stopGuard", "openrouter", "~typesafe/jev-latest");
	config.setClassifierOverride("toolGuard", "openrouter", "~typesafe/jev-latest");
	try {
		const ctx = makeCtx([
			"Stop guard",
			"Model: openrouter/configured-model",
			"openrouter/typesafe/jev-1.14",
			"Back",
			"Done",
		]);
		await ui.runModelFixesCommand(ctx as never);
		const loaded = await config.loadConfig();
		assert.equal(loaded.stopGuard.provider, "openrouter");
		assert.equal(loaded.stopGuard.model, "typesafe/jev-1.14");
		assert.equal(loaded.toolGuard.provider, "openrouter");
		assert.equal(loaded.toolGuard.model, "~typesafe/jev-latest");
	} finally {
		config.clearClassifierOverrides();
	}
});

test("reselecting the stored model clears the session override", async () => {
	resetSettings({
		modelFixes: {
			stopGuard: { provider: "openrouter", model: "configured-model" },
			toolGuard: { provider: "openrouter", model: "configured-model" },
		},
	});
	config.clearClassifierOverrides();
	config.setClassifierOverride("stopGuard", "openrouter", "~typesafe/jev-latest");
	config.setClassifierOverride("toolGuard", "openrouter", "~typesafe/jev-latest");
	try {
		const ctx = makeCtx(
			[
				"Stop guard",
				"Model: openrouter/configured-model",
				"openrouter/configured-model",
				"Back",
				"Tool guard",
				"Model: openrouter/configured-model",
				"openrouter/configured-model",
				"Back",
				"Done",
			],
			[],
			[],
			[],
			[],
			[
				{ provider: "openrouter", id: "~typesafe/jev-latest" },
				{ provider: "openrouter", id: "configured-model" },
			],
		);
		await ui.runModelFixesCommand(ctx as never);
		const loaded = await config.loadConfig();
		assert.equal(loaded.stopGuard.model, "configured-model");
		assert.equal(loaded.toolGuard.model, "configured-model");
	} finally {
		config.clearClassifierOverrides();
	}
});

test("the non-TUI path prints a summary and saves nothing", async () => {
	resetSettings();
	const notices: string[] = [];
	const ctx = makeCtx([], [], [], [], notices);
	ctx.hasUI = false;
	ctx.mode = "print";
	await ui.runModelFixesCommand(ctx as never);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /Stop guard: on/);
	assert.match(notices[0], /Tool guard: on/);
	assert.match(notices[0], /Image guard: on/);
});

test("the row list filters items as you type", async () => {
	const list = await import("../extensions/model-fixes/searchable-list.ts");
	const items = [
		{ value: "openrouter/~typesafe/jev-latest", label: "openrouter/~typesafe/jev-latest" },
		{ value: "openrouter/cloudflare/clef", label: "openrouter/cloudflare/clef" },
		{ value: "openrouter/typesafe/jev-1.14", label: "openrouter/typesafe/jev-1.14" },
	];
	assert.deepEqual(
		list.filterItems(items, "clef").map((item) => item.value),
		["openrouter/cloudflare/clef"],
	);
	assert.deepEqual(
		list.filterItems(items, "jev").map((item) => item.value).sort(),
		["openrouter/typesafe/jev-1.14", "openrouter/~typesafe/jev-latest"],
	);
	assert.equal(list.filterItems(items, "").length, 3);
});

test("the guard rows show the new model after the picker returns", async () => {
	resetSettings();
	const offered: string[][] = [];
	const ctx = makeCtx(
		["Stop guard", "Model: (not set)", "openrouter/typesafe/jev-1.14", "Enabled", "off", "Back", "Done"],
		[],
		[],
		offered,
	);
	await ui.runModelFixesCommand(ctx as never);
	assert.ok(
		offered.some((options) => options.includes("Model: openrouter/typesafe/jev-1.14")),
		"the row list shows the model that the picker returned",
	);
});

test("a blank prompt editor on the default text saves nothing", async () => {
	resetSettings();
	const ctx = makeCtx(["Stop guard", "Nudge", "Back", "Done"], [], ["   "]);
	await ui.runModelFixesCommand(ctx as never);
	assert.equal(existsSync(join(dir, "settings.json")), false);
});

test("clearing a custom prompt restores the default row and keeps it", async () => {
	resetSettings({ modelFixes: { stopGuard: { nudge: "Custom nudge." } } });
	const offered: string[][] = [];
	const ctx = makeCtx(["Stop guard", "Nudge", "Back", "Done"], [], ["   "], offered);
	await ui.runModelFixesCommand(ctx as never);
	const stopRows = offered.filter((rows) => rows.some((row) => row.startsWith("Nudge: ")));
	const rows = stopRows[stopRows.length - 1];
	const nudge = rows.find((row) => row.startsWith("Nudge: "));
	assert.ok(nudge !== undefined && nudge.slice("Nudge: ".length).trim().length > 0);
	const saved = await config.loadConfig();
	assert.equal(saved.stopGuard.nudge, config.DEFAULT_CONFIG.stopGuard.nudge);
});

test("a failed save keeps the menu state and leaves settings untouched", async () => {
	resetSettings();
	const broken = "{ not json";
	writeFileSync(join(dir, "settings.json"), broken);
	const offered: string[][] = [];
	const notices: string[] = [];
	const ctx = makeCtx(["Tool guard", "Enabled", "off", "Back", "Done"], [], [], offered, notices);
	await ui.runModelFixesCommand(ctx as never);
	assert.ok(notices.some((line) => line.includes("Could not save settings")));
	const toolRows = offered.filter((rows) => rows.some((row) => row.startsWith("Enabled: ")));
	assert.ok(toolRows[toolRows.length - 1].includes("Enabled: on"));
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), broken);
});

test("a failed save keeps the session classifier override", async () => {
	resetSettings();
	const broken = "{ not json";
	writeFileSync(join(dir, "settings.json"), broken);
	config.clearClassifierOverrides();
	config.setClassifierOverride("stopGuard", "openrouter", "~typesafe/jev-latest");
	try {
		const ctx = makeCtx([
			"Stop guard",
			"Model",
			"openrouter/typesafe/jev-1.14",
			"Back",
			"Done",
		]);
		await ui.runModelFixesCommand(ctx as never);
		const loaded = await config.loadConfig();
		assert.equal(loaded.stopGuard.model, "~typesafe/jev-latest");
	} finally {
		config.clearClassifierOverrides();
	}
});
