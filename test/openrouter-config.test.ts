import assert from "node:assert/strict";
import { test } from "node:test";
import {
	anchorEnabledModels,
	applyModelSettings,
	DEFAULT_CONFIG,
	normalizeConfig,
	normalizeSuffix,
	providerPinFor,
	resolveSuffix,
	serviceTierFor,
	stripRoutingSuffixes,
	suffixFor,
} from "../extensions/openrouter-tools/config.ts";

test("normalizeConfig keeps valid values and drops invalid values", () => {
	const config = normalizeConfig({
		defaultSuffix: ":nitro",
		modelSuffixes: { "vendor/model": ":floor", bad: 1 },
		serviceTier: "priority",
		modelServiceTiers: { "vendor/model": "flex", other: "bogus" },
		modelProviderPins: { "vendor/model": "fireworks/us" },
		allowFallbacks: false,
	});
	assert.equal(config.defaultSuffix, ":nitro");
	assert.deepEqual(config.modelSuffixes, { "vendor/model": ":floor" });
	assert.equal(config.serviceTier, "priority");
	assert.deepEqual(config.modelServiceTiers, { "vendor/model": "flex" });
	assert.deepEqual(config.modelProviderPins, { "vendor/model": "fireworks/us" });
	assert.equal(config.allowFallbacks, false);
	assert.deepEqual(normalizeConfig(null), DEFAULT_CONFIG);
});

test("normalizeSuffix adds one colon and rejects unknown values", () => {
	assert.equal(normalizeSuffix("nitro"), ":nitro");
	assert.equal(normalizeSuffix(" :floor "), ":floor");
	assert.equal(normalizeSuffix(""), "");
	assert.equal(normalizeSuffix(":unknown"), "");
});

test("per-model values win and accept a provider prefix", () => {
	const config = normalizeConfig({
		defaultSuffix: ":nitro",
		modelSuffixes: { "openrouter/vendor/model": ":exacto" },
		serviceTier: "priority",
		modelServiceTiers: { "vendor/model": "flex" },
		modelProviderPins: { "openrouter/vendor/model": "fireworks/us" },
	});
	assert.equal(suffixFor(config, "vendor/model"), ":exacto");
	assert.equal(serviceTierFor(config, "vendor/model"), "flex");
	assert.equal(providerPinFor(config, "vendor/model"), "fireworks/us");
});

test("stripRoutingSuffixes removes routing suffixes and keeps catalog variants", () => {
	assert.equal(stripRoutingSuffixes("vendor/model:nitro"), "vendor/model");
	assert.equal(stripRoutingSuffixes("vendor/model:free:nitro"), "vendor/model:free");
	assert.equal(stripRoutingSuffixes("vendor/model:exacto:floor"), "vendor/model");
	assert.equal(stripRoutingSuffixes("vendor/model:free"), "vendor/model:free");
});

test("resolveSuffix allows :free only when the catalog entry exists", () => {
	const config = normalizeConfig({ modelSuffixes: { "vendor/model": ":free" } });
	assert.equal(resolveSuffix(config, "vendor/model", new Set(["vendor/model"])), "");
	assert.equal(resolveSuffix(config, "vendor/model", new Set(["vendor/model:free"])), ":free");
});

test("applyModelSettings sets model id, provider routing, and service tier", () => {
	const config = normalizeConfig({
		defaultSuffix: ":nitro",
		serviceTier: "priority",
		modelProviderPins: { "vendor/model": "fireworks/us" },
		allowFallbacks: false,
	});
	const source = {
		id: "vendor/model:floor",
		name: "Model",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
		compat: { openRouterRouting: { order: ["old"] }, thinkingFormat: "openrouter" },
		samplingParams: { service_tier: "flex", top_p: 0.9 },
	};
	const next = applyModelSettings(source as any, config, new Set(["vendor/model"]));
	assert.equal(next.id, "vendor/model:nitro");
	assert.deepEqual((next as any).compat.openRouterRouting, {
		order: ["fireworks/us"],
		allow_fallbacks: false,
	});
	assert.equal((next as any).compat.thinkingFormat, "openrouter");
	assert.deepEqual((next as any).samplingParams, { service_tier: "priority", top_p: 0.9 });
});

test("applyModelSettings clears an old pin and service tier", () => {
	const config = normalizeConfig({});
	const source = {
		id: "vendor/model:nitro",
		name: "Model",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
		compat: { openRouterRouting: { order: ["old"] } },
		samplingParams: { service_tier: "priority" },
	};
	const next = applyModelSettings(source as any, config);
	assert.equal(next.id, "vendor/model");
	assert.equal((next as any).compat.openRouterRouting, undefined);
	assert.equal((next as any).samplingParams, undefined);
});

test("anchorEnabledModels anchors exact OpenRouter patterns only", () => {
	const config = normalizeConfig({ defaultSuffix: ":nitro" });
	const [patterns, changed] = anchorEnabledModels(
		[
			"openrouter/vendor/model:nitro",
			"openrouter/vendor/model{,:*}",
			"openrouter/@preset/deepseek-v41-flash-1214-nitro",
			"openrouter/vendor/model:free",
			"other/provider/model",
		],
		config,
	);
	assert.equal(changed, 2);
	assert.deepEqual(patterns, [
		"openrouter/vendor/model{,:*}",
		"openrouter/vendor/model{,:*}",
		"openrouter/@preset/deepseek-v41-flash-1214-nitro",
		"openrouter/vendor/model:free{,:*}",
		"other/provider/model",
	]);
});
