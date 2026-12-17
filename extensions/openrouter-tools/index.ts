/**
 * OpenRouter tool: let the agent call any OpenRouter REST route directly with
 * the credential that the harness already stores.
 */
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createOpenRouterProvider } from "./catalog.js";
import {
	BASE_URL,
	PROVIDER,
	REQUEST_TIMEOUT_MS,
	ROUTING_SUFFIXES,
	SERVICE_TIERS,
	anchorEnabledModels,
	loadConfig,
	normalizeConfig,
	normalizeSuffix,
	saveConfig,
	type OpenRouterConfig,
	type ServiceTier,
} from "./config.js";
import { requestJson } from "./http.js";
import { editStringMap, providerRows, searchableList, valueRows, type ListRow } from "./ui.js";

const DESCRIPTION =
	"Call an OpenRouter REST route with the stored API key. " +
	`Paths are relative to ${BASE_URL}, for example "models", "credits", or "chat/completions". ` +
	"For example: list the text models with path \"models\". Read the remaining credit with path \"credits\".";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "openrouter_request",
		label: "OpenRouter Request",
		description: DESCRIPTION,
		parameters: Type.Object({
			method: Type.Union([Type.Literal("GET"), Type.Literal("POST")], {
				description: "HTTP method. Use GET for reads and POST for writes.",
			}),
			path: Type.String({
				description: "Route relative to the OpenRouter base URL. A leading slash is optional.",
			}),
			body: Type.Optional(Type.Unknown({ description: "JSON body for a POST request." })),
		}),
		annotations: { openWorldHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const key = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
			const result = await requestJson(params.method, params.path, {
				baseUrl: BASE_URL,
				timeoutMs: REQUEST_TIMEOUT_MS,
				body: params.body,
				signal,
				key,
			});
			const body =
				result === undefined ? "" : typeof result === "string" ? result : JSON.stringify(result, null, 2);
			const text = body.trim() ? body : "(empty response body)";
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});

	pi.registerProvider(createOpenRouterProvider());

	pi.on("session_start", async () => {
		try {
			const path = join(homedir(), ".pi", "agent", "settings.json");
			const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
			const settings = parsed as Record<string, unknown>;
			const [anchored, changed] = anchorEnabledModels(settings.enabledModels, await loadConfig());
			if (changed > 0) {
				settings.enabledModels = anchored;
				await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
			}
		} catch {
			// Anchoring is best effort. The next settings save anchors the patterns.
		}
	});

	pi.registerCommand("openrouter", {
		description: "Configure OpenRouter suffixes, service tiers, and provider pins",
		handler: async (_args, ctx) => {
			try {
				await runOpenRouterCommand(ctx);
			} catch (error) {
				ctx.ui.notify(
					`OpenRouter routing error: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}

const SETTINGS_SUFFIXES = ["", ...ROUTING_SUFFIXES, ":free"] as const;

function suffixRows(): ListRow[] {
	return SETTINGS_SUFFIXES.map((value) => ({
		value,
		label: value === "" ? "(none)" : value,
	}));
}

function countOf(map: Record<string, unknown>): number {
	return Object.keys(map).length;
}

function summaryText(config: OpenRouterConfig): string {
	return [
		"OpenRouter routing",
		`Default suffix: ${config.defaultSuffix || "(none)"}`,
		`Service tier: ${config.serviceTier}`,
		`Allow fallbacks: ${config.allowFallbacks ? "on" : "off"}`,
		`Per-model suffixes: ${countOf(config.modelSuffixes)}`,
		`Per-model service tiers: ${countOf(config.modelServiceTiers)}`,
		`Per-model provider pins: ${countOf(config.modelProviderPins)}`,
	].join("\n");
}

async function refreshModels(ctx: ExtensionCommandContext): Promise<void> {
	const result = await ctx.modelRegistry.refresh({
		providers: [PROVIDER],
		allowNetwork: true,
		force: true,
	});
	if (result.errors.size > 0) {
		const first = [...result.errors.values()][0];
		ctx.ui.notify(`OpenRouter refresh failed: ${first.message}`, "warning");
		return;
	}
	ctx.ui.notify("OpenRouter models refreshed.", "info");
}

async function runOpenRouterCommand(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(summaryText(await loadConfig()));
		return;
	}
	let config = await loadConfig();
	while (true) {
		config = normalizeConfig(config);
		const rows: ListRow[] = [
			{ value: "default-suffix", label: `Default suffix: ${config.defaultSuffix || "(none)"}` },
			{ value: "service-tier", label: `Service tier: ${config.serviceTier}` },
			{ value: "allow-fallbacks", label: `Allow fallbacks: ${config.allowFallbacks ? "on" : "off"}` },
			{ value: "model-suffixes", label: `Per-model suffixes (${countOf(config.modelSuffixes)})` },
			{ value: "model-tiers", label: `Per-model service tiers (${countOf(config.modelServiceTiers)})` },
			{ value: "model-pins", label: `Per-model provider pins (${countOf(config.modelProviderPins)})` },
			{ value: "refresh", label: "Refresh models" },
			{ value: "done", label: "Done" },
		];
		const choice = await searchableList(ctx, "OpenRouter routing", rows);
		if (choice === undefined || choice === "done") return;
		if (choice === "refresh") {
			await refreshModels(ctx);
			continue;
		}
		if (choice === "default-suffix") {
			const picked = await searchableList(ctx, "Default suffix", suffixRows());
			if (picked === undefined) continue;
			config = { ...config, defaultSuffix: normalizeSuffix(picked) };
			await saveConfig(config);
			await refreshModels(ctx);
			continue;
		}
		if (choice === "service-tier") {
			const picked = await searchableList(ctx, "Service tier", valueRows([...SERVICE_TIERS]));
			if (picked === undefined) continue;
			config = { ...config, serviceTier: picked as ServiceTier };
			await saveConfig(config);
			await refreshModels(ctx);
			continue;
		}
		if (choice === "allow-fallbacks") {
			const picked = await searchableList(ctx, "Allow fallbacks", valueRows(["on", "off"]));
			if (picked === undefined) continue;
			config = { ...config, allowFallbacks: picked === "on" };
			await saveConfig(config);
			await refreshModels(ctx);
			continue;
		}
		if (choice === "model-suffixes") {
			const next = await editStringMap(ctx, "Per-model suffixes", config.modelSuffixes, () => suffixRows());
			if (JSON.stringify(next) === JSON.stringify(config.modelSuffixes)) continue;
			config = { ...config, modelSuffixes: next };
			await saveConfig(config);
			await refreshModels(ctx);
			continue;
		}
		if (choice === "model-tiers") {
			const next = await editStringMap(ctx, "Per-model service tiers", config.modelServiceTiers, () =>
				valueRows([...SERVICE_TIERS]),
			);
			if (JSON.stringify(next) === JSON.stringify(config.modelServiceTiers)) continue;
			config = { ...config, modelServiceTiers: next as Record<string, ServiceTier> };
			await saveConfig(config);
			await refreshModels(ctx);
			continue;
		}
		if (choice === "model-pins") {
			const next = await editStringMap(ctx, "Per-model provider pins", config.modelProviderPins, (key) =>
				providerRows(ctx, key),
			);
			if (JSON.stringify(next) === JSON.stringify(config.modelProviderPins)) continue;
			config = { ...config, modelProviderPins: next };
			await saveConfig(config);
			await refreshModels(ctx);
			continue;
		}
	}
}
