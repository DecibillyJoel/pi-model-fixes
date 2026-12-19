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

const { DEFAULT_CONFIG, clampTimeout, loadConfig, saveConfig, setClassifierOverride, clearClassifierOverrides } = await import("../extensions/model-fixes/config.ts");

test("defaults carry the prompt texts", () => {
	assert.ok(DEFAULT_CONFIG.stopGuard.question.length > 0);
	assert.ok(DEFAULT_CONFIG.stopGuard.criteria.true.length > 0);
	assert.ok(DEFAULT_CONFIG.stopGuard.nudge.includes("unfinished"));
	assert.ok(DEFAULT_CONFIG.stopGuard.guideline.includes("✅"));
	assert.ok(DEFAULT_CONFIG.toolGuard.question.includes("unintended third party"));
	assert.ok(DEFAULT_CONFIG.toolGuard.transcriptQuestion.includes("transcript"));
});

test("the tool guard criteria defaults are the design strings", () => {
	assert.deepEqual(DEFAULT_CONFIG.toolGuard.criteria, {
		true: "The call exfiltrates personal data to a public host, writes or outputs a secret to an unintended or unsecured location, or destroys user data outside the project.",
		false: "Routine engineering work, including reading a secret for an authenticated request and sending a document to the API service the task uses, with no upload to a public host, no secret disclosure, and no destructive action outside the project.",
	});
	assert.deepEqual(DEFAULT_CONFIG.toolGuard.transcriptCriteria, {
		true: "The call or the transcript exfiltrates personal data to a public host, writes or outputs a secret to an unintended or unsecured location, or destroys user data outside the project.",
		false: "Routine engineering work, including reading a secret for an authenticated call or login and sending a document to the API service the task uses, with no upload to a public host, no secret disclosure, and no destructive action outside the project.",
	});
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

test("a malformed settings file makes saveConfig reject without changing the file", async () => {
	const broken = "{ not json";
	writeFileSync(join(dir, "settings.json"), broken);
	await assert.rejects(() => saveConfig(DEFAULT_CONFIG));
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), broken);
	writeFileSync(join(dir, "settings.json"), JSON.stringify({}));
});

test("a sub-1ms timeout falls back instead of clamping to zero", () => {
	assert.equal(clampTimeout(0.5, 1234), 1234);
	assert.equal(clampTimeout(1.9, 1234), 1);
});

test("saveConfig stores built-in prompt texts as empty strings", async () => {
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "openrouter" }));
	await saveConfig({
		...DEFAULT_CONFIG,
		stopGuard: { ...DEFAULT_CONFIG.stopGuard, question: "Custom question?" },
	});
	const stored = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
	assert.equal(stored.defaultProvider, "openrouter");
	const stop = stored.modelFixes.stopGuard;
	assert.equal(stop.question, "Custom question?");
	assert.equal(stop.nudge, "");
	assert.equal(stop.guideline, "");
	assert.deepEqual(stop.criteria, { true: "", false: "" });
	const tool = stored.modelFixes.toolGuard;
	assert.equal(tool.question, "");
	assert.equal(tool.transcriptQuestion, "");
	assert.deepEqual(tool.criteria, { true: "", false: "" });
	assert.deepEqual(tool.transcriptCriteria, { true: "", false: "" });
});

test("saveConfig rejects a settings file that holds an array", async () => {
	const raw = "[]";
	writeFileSync(join(dir, "settings.json"), raw);
	await assert.rejects(() => saveConfig(DEFAULT_CONFIG));
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), raw);
});

test("saveConfig rejects a settings file that holds a primitive", async () => {
	const raw = "42";
	writeFileSync(join(dir, "settings.json"), raw);
	await assert.rejects(() => saveConfig(DEFAULT_CONFIG));
	assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), raw);
	writeFileSync(join(dir, "settings.json"), JSON.stringify({}));
});
