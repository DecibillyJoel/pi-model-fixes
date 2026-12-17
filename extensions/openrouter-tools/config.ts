import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** Where the tool sends requests. */
export const BASE_URL = "https://openrouter.ai/api/v1";

/** Time limit for one request, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 90_000;

/** The provider id whose stored credential the tool uses. */
export const PROVIDER = "openrouter";

/** Service tiers the UI offers. */
export const SERVICE_TIERS = ["auto", "default", "flex", "priority", "ultrafast"] as const;

/** One service tier value. */
export type ServiceTier = (typeof SERVICE_TIERS)[number];

/** Routing suffixes OpenRouter documents. */
export const ROUTING_SUFFIXES = [":nitro", ":floor", ":exacto"] as const;

const STRIPPABLE_SUFFIXES = [":nitro", ":floor", ":exacto", ":online"] as const;
const VALID_SUFFIXES = new Set([...ROUTING_SUFFIXES, ":free"]);

/** Settings block for OpenRouter model routing. */
export interface OpenRouterConfig {
	defaultSuffix: string;
	modelSuffixes: Record<string, string>;
	serviceTier: ServiceTier;
	modelServiceTiers: Record<string, ServiceTier>;
	modelProviderPins: Record<string, string>;
	allowFallbacks: boolean;
}

/** Default routing settings. */
export const DEFAULT_CONFIG: OpenRouterConfig = {
	defaultSuffix: "",
	modelSuffixes: {},
	serviceTier: "auto",
	modelServiceTiers: {},
	modelProviderPins: {},
	allowFallbacks: true,
};

function isRecord(value: unknown): value is { [key: string]: unknown } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize one suffix value. Empty means no suffix. */
export function normalizeSuffix(value: string): string {
	const trimmed = value.trim().toLowerCase();
	if (!trimmed) return "";
	const suffix = trimmed.startsWith(":") ? trimmed : `:${trimmed}`;
	return VALID_SUFFIXES.has(suffix) ? suffix : "";
}

function normalizeTier(value: unknown): ServiceTier {
	return SERVICE_TIERS.includes(value as ServiceTier) ? (value as ServiceTier) : "auto";
}

/** Validate a settings value and fill the defaults. */
export function normalizeConfig(raw: unknown): OpenRouterConfig {
	const source = isRecord(raw) ? raw : {};
	const modelSuffixes: Record<string, string> = {};
	if (isRecord(source.modelSuffixes)) {
		for (const [key, value] of Object.entries(source.modelSuffixes)) {
			if (typeof value !== "string") continue;
			const suffix = normalizeSuffix(value);
			if (suffix) modelSuffixes[key] = suffix;
		}
	}
	const modelServiceTiers: Record<string, ServiceTier> = {};
	if (isRecord(source.modelServiceTiers)) {
		for (const [key, value] of Object.entries(source.modelServiceTiers)) {
			if (SERVICE_TIERS.includes(value as ServiceTier)) modelServiceTiers[key] = value as ServiceTier;
		}
	}
	const modelProviderPins: Record<string, string> = {};
	if (isRecord(source.modelProviderPins)) {
		for (const [key, value] of Object.entries(source.modelProviderPins)) {
			if (typeof value === "string" && value.trim()) modelProviderPins[key] = value.trim();
		}
	}
	return {
		defaultSuffix: typeof source.defaultSuffix === "string" ? normalizeSuffix(source.defaultSuffix) : "",
		modelSuffixes,
		serviceTier: normalizeTier(source.serviceTier),
		modelServiceTiers,
		modelProviderPins,
		allowFallbacks: typeof source.allowFallbacks === "boolean" ? source.allowFallbacks : true,
	};
}

function configKeyVariants(canonicalId: string): string[] {
	const stripped = stripRoutingSuffixes(canonicalId);
	const withoutFree = stripped.endsWith(":free") ? stripped.slice(0, -":free".length) : stripped;
	const variants = [canonicalId, stripped, withoutFree, `openrouter/${canonicalId}`, `openrouter/${stripped}`, `openrouter/${withoutFree}`];
	return [...new Set(variants)];
}

function lookupValue<T>(map: Record<string, T>, canonicalId: string): T | undefined {
	for (const key of configKeyVariants(canonicalId)) {
		if (key in map) return map[key];
	}
	return undefined;
}

/** Return the configured suffix for one canonical model id. */
export function suffixFor(config: OpenRouterConfig, canonicalId: string): string {
	return lookupValue(config.modelSuffixes, canonicalId) ?? config.defaultSuffix;
}

/** Return the configured service tier for one canonical model id. */
export function serviceTierFor(config: OpenRouterConfig, canonicalId: string): ServiceTier {
	return lookupValue(config.modelServiceTiers, canonicalId) ?? config.serviceTier;
}

/** Return the configured provider pin for one canonical model id. */
export function providerPinFor(config: OpenRouterConfig, canonicalId: string): string {
	return lookupValue(config.modelProviderPins, canonicalId) ?? "";
}

/** Remove routing suffixes from a model id and keep catalog variants. */
export function stripRoutingSuffixes(id: string): string {
	let result = id;
	for (;;) {
		const suffix = STRIPPABLE_SUFFIXES.find((candidate) => result.endsWith(candidate));
		if (!suffix) return result;
		result = result.slice(0, -suffix.length);
	}
}

/** Return the suffix to append. The `:free` suffix needs a catalog entry. */
export function resolveSuffix(config: OpenRouterConfig, canonicalId: string, catalogIds?: ReadonlySet<string>): string {
	const canonical = stripRoutingSuffixes(canonicalId);
	const suffix = suffixFor(config, canonical);
	if (suffix === ":free") return catalogIds?.has(`${canonical}:free`) ? ":free" : "";
	return suffix;
}

/** Return a copy of one model with the configured suffix, pin, and tier. */
export function applyModelSettings<T extends ProviderModelConfig>(model: T, config: OpenRouterConfig, catalogIds?: ReadonlySet<string>): T {
	const source = model as unknown as { id: string; compat?: { openRouterRouting?: unknown; [key: string]: unknown }; samplingParams?: { service_tier?: string; [key: string]: unknown } };
	const stripped = stripRoutingSuffixes(source.id);
	const configId = stripped.endsWith(":free") ? stripped.slice(0, -":free".length) : stripped;
	let suffix = resolveSuffix(config, configId, catalogIds);
	if (suffix === ":free" && stripped.endsWith(":free")) suffix = "";
	const next: { id: string; compat?: { openRouterRouting?: unknown; [key: string]: unknown }; samplingParams?: { service_tier?: string; [key: string]: unknown } } = { ...(source as object), id: `${stripped}${suffix}` };
	const compat: { openRouterRouting?: unknown; [key: string]: unknown } = { ...(source.compat ?? {}) };
	const pin = providerPinFor(config, configId);
	if (pin) compat.openRouterRouting = { order: [pin], allow_fallbacks: config.allowFallbacks };
	else delete compat.openRouterRouting;
	if (Object.keys(compat).length || source.compat !== undefined) next.compat = compat;
	else delete next.compat;
	const tier = serviceTierFor(config, configId);
	let params: { service_tier?: string; [key: string]: unknown } | undefined = source.samplingParams ? { ...source.samplingParams } : undefined;
	if (tier === "auto") {
		if (params) {
			delete params.service_tier;
			if (!Object.keys(params).length) params = undefined;
		}
	} else {
		params = { ...(params ?? {}), service_tier: tier };
	}
	if (params) next.samplingParams = params;
	else delete next.samplingParams;
	return next as T;
}

/** One preset row from the presets list endpoint. */
export interface PresetSummary {
	slug: string;
	name?: string;
	description?: string;
}

/** One preset with its stored model id. */
export interface PresetInfo extends PresetSummary {
	modelId?: string;
}

/** Read a model id from a string, a list, or a model object. */
export function parsePresetModelId(configModel: unknown): string | undefined {
	if (typeof configModel === "string") {
		const trimmed = configModel.trim();
		return trimmed ? trimmed : undefined;
	}
	if (Array.isArray(configModel)) {
		for (const entry of configModel) {
			const parsed = parsePresetModelId(entry);
			if (parsed) return parsed;
		}
		return undefined;
	}
	if (isRecord(configModel)) return parsePresetModelId(configModel.model);
	return undefined;
}

function presetSummaryFrom(entry: { [key: string]: unknown }): PresetSummary | undefined {
	const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
	if (!slug) return undefined;
	const summary: PresetSummary = { slug };
	if (typeof entry.name === "string" && entry.name) summary.name = entry.name;
	if (typeof entry.description === "string" && entry.description) summary.description = entry.description;
	return summary;
}

function presetData(raw: unknown): { [key: string]: unknown } | undefined {
	if (!isRecord(raw)) return undefined;
	return isRecord(raw.data) ? raw.data : raw;
}

/** Read preset summaries from a presets list response. */
export function parsePresetList(raw: unknown): PresetSummary[] {
	let entries: unknown[] = [];
	if (Array.isArray(raw)) entries = raw;
	else if (isRecord(raw) && Array.isArray(raw.data)) entries = raw.data;
	const summaries: PresetSummary[] = [];
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const summary = presetSummaryFrom(entry);
		if (summary) summaries.push(summary);
	}
	return summaries;
}

/** Read one preset and its designated-version model id. */
export function parsePresetDetail(raw: unknown): PresetInfo | undefined {
	const data = presetData(raw);
	if (!data) return undefined;
	const summary = presetSummaryFrom(data);
	if (!summary) return undefined;
	const version = isRecord(data.designated_version) ? data.designated_version : undefined;
	const versionConfig = version && isRecord(version.config) ? version.config : undefined;
	const modelId = versionConfig ? parsePresetModelId(versionConfig.model) : undefined;
	return modelId ? { ...summary, modelId } : summary;
}

function presetModel<T extends ProviderModelConfig>(preset: PresetInfo, source: T | undefined): T {
	if (!source) {
		const fallback = {
			id: `@preset/${preset.slug}`,
			name: preset.name ?? preset.slug,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		} as unknown as T;
		return fallback;
	}
	const clone = { ...source } as { id: string; name: string; compat?: { openRouterRouting?: unknown; [key: string]: unknown }; samplingParams?: { service_tier?: string; [key: string]: unknown } };
	clone.id = `@preset/${preset.slug}`;
	if (preset.name) clone.name = preset.name;
	if (clone.compat) {
		const compat = { ...clone.compat };
		delete compat.openRouterRouting;
		if (Object.keys(compat).length) clone.compat = compat;
		else delete clone.compat;
	}
	if (clone.samplingParams) {
		const params = { ...clone.samplingParams };
		delete params.service_tier;
		if (Object.keys(params).length) clone.samplingParams = params;
		else delete clone.samplingParams;
	}
	return clone as T;
}

/** Apply routing settings to catalog models and append preset models. */
export function synthesizeModels(catalog: readonly ProviderModelConfig[], presets: readonly PresetInfo[], config: OpenRouterConfig): ProviderModelConfig[] {
	const catalogIds = new Set(catalog.map((model) => model.id));
	const sourceById = new Map<string, ProviderModelConfig>();
	for (const model of catalog) {
		if (!sourceById.has(model.id)) sourceById.set(model.id, model);
	}
	const seen = new Set<string>();
	const models: ProviderModelConfig[] = [];
	for (const model of catalog) {
		const applied = applyModelSettings(model, config, catalogIds);
		if (seen.has(applied.id)) continue;
		seen.add(applied.id);
		models.push(applied);
	}
	for (const preset of presets) {
		if (!preset.slug) continue;
		const id = `@preset/${preset.slug}`;
		if (seen.has(id)) continue;
		const exact = preset.modelId ? sourceById.get(preset.modelId) : undefined;
		const stripped = preset.modelId ? sourceById.get(stripRoutingSuffixes(preset.modelId)) : undefined;
		models.push(presetModel(preset, exact ?? stripped));
		seen.add(id);
	}
	return models;
}

/** Append stored chat models that the live catalog lacks. Catalog entries win. */
export function mergeStoredChatModels(catalog: readonly ProviderModelConfig[], stored: readonly ProviderModelConfig[]): ProviderModelConfig[] {
	const known = new Set(catalog.map((model) => model.id));
	const merged = [...catalog];
	for (const model of stored) {
		if (model.id.startsWith("@preset/")) continue;
		const type = (model as { type?: string }).type;
		if (type && type !== "chat") continue;
		if (known.has(model.id)) continue;
		known.add(model.id);
		merged.push(model);
	}
	return merged;
}

/** Reapply routing settings to stored models. Preset entries stay unchanged. */
export function reapplyStoredModels(models: readonly ProviderModelConfig[], config: OpenRouterConfig): ProviderModelConfig[] {
	const catalogIds = new Set(models.map((model) => model.id));
	return models.map((model) => {
		if (model.id.startsWith("@preset/")) return model;
		const type = (model as { type?: string }).type;
		if (type && type !== "chat") return model;
		return applyModelSettings(model, config, catalogIds);
	});
}

const SETTINGS_PATH = join(homedir(), ".pi", "agent", "settings.json");

async function readSettings(): Promise<Record<string, unknown>> {
	try {
		const text = await readFile(SETTINGS_PATH, "utf8");
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** Read the OpenRouter settings block. */
export async function loadConfig(): Promise<OpenRouterConfig> {
	const settings = await readSettings();
	return normalizeConfig(settings.openrouter);
}

/** Save the OpenRouter settings block and keep every other settings key. */
export async function saveConfig(config: OpenRouterConfig): Promise<void> {
	const normalized = normalizeConfig(config);
	const settings = await readSettings();
	settings.openrouter = normalized;
	if (Array.isArray(settings.enabledModels)) {
		const [anchored] = anchorEnabledModels(settings.enabledModels, normalized);
		settings.enabledModels = anchored;
	}
	await mkdir(dirname(SETTINGS_PATH), { recursive: true });
	await writeFile(SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** Anchor exact OpenRouter patterns so one scoped model matches its variants. */
export function anchorEnabledModels(patterns: unknown, _config: OpenRouterConfig): [unknown, number] {
	if (!Array.isArray(patterns)) return [patterns, 0];
	let changed = 0;
	const next = patterns.map((pattern) => {
		if (typeof pattern !== "string") return pattern;
		if (!pattern.startsWith("openrouter/")) return pattern;
		const rest = pattern.slice("openrouter/".length);
		if (rest.startsWith("@preset/")) return pattern;
		if (rest.includes("{")) return pattern;
		const anchored = `openrouter/${stripRoutingSuffixes(rest)}{,:*}`;
		if (anchored !== pattern) changed++;
		return anchored;
	});
	return [next, changed];
}
