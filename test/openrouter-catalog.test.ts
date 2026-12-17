import assert from "node:assert/strict";
import { test } from "node:test";
import {
	mergeStoredChatModels,
	normalizeConfig,
	parsePresetDetail,
	parsePresetList,
	parsePresetModelId,
	reapplyStoredModels,
	synthesizeModels,
} from "../extensions/openrouter-tools/config.ts";

const base = {
	id: "deepseek/deepseek-v4.1-flash-1214",
	name: "DeepSeek V4.1 Flash 1214",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0.034, output: 0.46, cacheRead: 0.009, cacheWrite: 0 },
	contextWindow: 1048576,
	maxTokens: 393216,
	compat: { thinkingFormat: "openrouter" },
} as any;

test("parsePresetModelId accepts strings, arrays, and model objects", () => {
	assert.equal(parsePresetModelId("a/b:nitro"), "a/b:nitro");
	assert.equal(parsePresetModelId(["a/b", "c/d"]), "a/b");
	assert.equal(parsePresetModelId([{ model: "a/b" }, { model: "c/d" }]), "a/b");
	assert.equal(parsePresetModelId({ model: "a/b" }), "a/b");
	assert.equal(parsePresetModelId(undefined), undefined);
});

test("parsePresetList skips entries without a slug", () => {
	const list = parsePresetList({
		data: [
			{ slug: "one", name: "One", description: "First" },
			{ name: "No slug" },
			null,
		],
	});
	assert.deepEqual(list, [{ slug: "one", name: "One", description: "First" }]);
});

test("parsePresetDetail reads the designated version model", () => {
	const preset = parsePresetDetail({
		data: {
			slug: "one",
			name: "One",
			description: "First",
			designated_version: { config: { model: ["a/b:nitro"] } },
		},
	});
	assert.deepEqual(preset, {
		slug: "one",
		name: "One",
		description: "First",
		modelId: "a/b:nitro",
	});
});

test("synthesizeModels applies suffix, pin, tier, and adds presets", () => {
	const config = normalizeConfig({
		defaultSuffix: ":nitro",
		serviceTier: "priority",
		modelProviderPins: { "deepseek/deepseek-v4.1-flash-1214": "fireworks/us" },
	});
	const preview = {
		...base,
		id: "deepseek/deepseek-v4.1-flash-1214:free",
		name: "DeepSeek V4.1 Flash 1214 Free",
	};
	const models = synthesizeModels(
		[base, preview],
		[{ slug: "my-preset", name: "My Preset", modelId: "deepseek/deepseek-v4.1-flash-1214:nitro" }],
		config,
	);
	const main = models.find((m) => m.id === "deepseek/deepseek-v4.1-flash-1214:nitro") as any;
	assert.ok(main);
	assert.deepEqual(main.compat.openRouterRouting, {
		order: ["fireworks/us"],
		allow_fallbacks: true,
	});
	assert.equal(main.samplingParams.service_tier, "priority");
	const free = models.find((m) => m.id === "deepseek/deepseek-v4.1-flash-1214:free:nitro") as any;
	assert.ok(free);
	const preset = models.find((m) => m.id === "@preset/my-preset") as any;
	assert.ok(preset);
	assert.equal(preset.name, "My Preset");
	assert.equal(preset.contextWindow, 1048576);
	assert.equal(preset.compat.openRouterRouting, undefined);
	assert.equal(preset.samplingParams, undefined);
});

test("a preset without a catalog match still appears", () => {
	const models = synthesizeModels(
		[base],
		[{ slug: "orphan", name: "Orphan", modelId: "missing/model" }],
		normalizeConfig({}),
	);
	const preset = models.find((m) => m.id === "@preset/orphan") as any;
	assert.ok(preset);
	assert.equal(preset.reasoning, false);
	assert.deepEqual(preset.input, ["text"]);
	assert.equal(preset.contextWindow, 128000);
});

test("reapplyStoredModels strips an old suffix and keeps presets unchanged", () => {
	const old = {
		...base,
		id: "deepseek/deepseek-v4.1-flash-1214:nitro",
		compat: { openRouterRouting: { order: ["old"] } },
		samplingParams: { service_tier: "priority" },
	};
	const preset = { ...base, id: "@preset/one", name: "One" };
	const models = reapplyStoredModels([old as any, preset as any], normalizeConfig({ defaultSuffix: ":floor" }));
	assert.equal(models.find((m) => m.id === "deepseek/deepseek-v4.1-flash-1214:floor") !== undefined, true);
	assert.equal(models.find((m) => m.id === "@preset/one") !== undefined, true);
	assert.equal((models[0] as any).compat.openRouterRouting, undefined);
});

test("mergeStoredChatModels appends stored chat models the catalog lacks", () => {
	const storedOnly = { ...base, id: "new/model-1214", name: "New 1214" };
	const duplicate = { ...base, name: "Stale Duplicate" };
	const storedPreset = { ...base, id: "@preset/old", name: "Old Preset" };
	const storedImage = { ...base, id: "img/model", type: "image" };
	const merged = mergeStoredChatModels(
		[base] as any,
		[duplicate, storedOnly, storedPreset, storedImage] as any,
	);
	assert.equal(merged.length, 2);
	assert.equal(merged[0].name, base.name);
	assert.equal(merged[1].id, "new/model-1214");
});
