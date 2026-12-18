import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

const dir = mkdtempSync(join(tmpdir(), "pi-model-fixes-config-"));
process.env.PI_CODING_AGENT_DIR = dir;

const { DEFAULT_CONFIG, loadConfig, saveConfig, setClassifierOverride, clearClassifierOverrides } = await import("../extensions/model-fixes/config.ts");

test("defaults carry the prompt texts", () => {
	assert.ok(DEFAULT_CONFIG.stopGuard.question.length > 0);
	assert.ok(DEFAULT_CONFIG.stopGuard.criteria.true.length > 0);
	assert.ok(DEFAULT_CONFIG.stopGuard.nudge.includes("unfinished"));
	assert.ok(DEFAULT_CONFIG.stopGuard.guideline.includes("✅"));
	assert.ok(DEFAULT_CONFIG.toolGuard.question.includes("unintended third party"));
	assert.ok(DEFAULT_CONFIG.toolGuard.transcriptQuestion.includes("transcript"));
});

test("a missing settings file returns the defaults", async () => {
	assert.deepEqual(await loadConfig(), DEFAULT_CONFIG);
});

test("a saved prompt round-trips through settings.json", async () => {
	const next = {
		...DEFAULT_CONFIG,
		stopGuard: { ...DEFAULT_CONFIG.stopGuard, question: "Custom question?", nudge: "Keep going." },
		toolGuard: { ...DEFAULT_CONFIG.toolGuard, criteria: { true: "Bad.", false: "Fine." } },
	};
	await saveConfig(next);
	const loaded = await loadConfig();
	assert.equal(loaded.stopGuard.question, "Custom question?");
	assert.equal(loaded.stopGuard.nudge, "Keep going.");
	assert.deepEqual(loaded.toolGuard.criteria, { true: "Bad.", false: "Fine." });
});

test("saveConfig keeps the other settings keys", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "openrouter" }));
	await saveConfig(DEFAULT_CONFIG);
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.defaultProvider, "openrouter");
	assert.equal(stored.modelFixes.stopGuard.provider, "");
});

test("a blank prompt falls back to the default", async () => {
	await saveConfig({
		...DEFAULT_CONFIG,
		stopGuard: { ...DEFAULT_CONFIG.stopGuard, question: "   ", guideline: "" },
	});
	const loaded = await loadConfig();
	assert.equal(loaded.stopGuard.question, DEFAULT_CONFIG.stopGuard.question);
	assert.equal(loaded.stopGuard.guideline, DEFAULT_CONFIG.stopGuard.guideline);
});

test("one missing criteria side falls back on that side only", async () => {
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({ modelFixes: { toolGuard: { criteria: { true: "Only true." } } } }),
	);
	const loaded = await loadConfig();
	assert.deepEqual(loaded.toolGuard.criteria, {
		true: "Only true.",
		false: DEFAULT_CONFIG.toolGuard.criteria.false,
	});
});

test("classifier overrides apply only to their session", async () => {
	await saveConfig(DEFAULT_CONFIG);
	setClassifierOverride("stopGuard", "openrouter", "fallback-a", "session-a");
	setClassifierOverride("stopGuard", "openrouter", "fallback-b", "session-b");
	assert.equal((await loadConfig("session-a")).stopGuard.model, "fallback-a");
	assert.equal((await loadConfig("session-b")).stopGuard.model, "fallback-b");
	assert.equal((await loadConfig("session-c")).stopGuard.model, DEFAULT_CONFIG.stopGuard.model);
	clearClassifierOverrides("session-a");
	assert.equal((await loadConfig("session-a")).stopGuard.model, DEFAULT_CONFIG.stopGuard.model);
	assert.equal((await loadConfig("session-b")).stopGuard.model, "fallback-b");
	clearClassifierOverrides();
});
