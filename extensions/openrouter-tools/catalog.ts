/**
 * OpenRouter provider wrapper. The catalog that the wrapper returns carries
 * the routing suffix, provider pin, and service tier from settings. The base
 * provider still owns auth and request dispatch.
 */
import type { Provider, RefreshModelsContext } from "@earendil-works/pi-ai/models";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
	BASE_URL,
	PROVIDER,
	REQUEST_TIMEOUT_MS,
	loadConfig,
	mergeStoredChatModels,
	parsePresetDetail,
	parsePresetList,
	reapplyStoredModels,
	synthesizeModels,
	type PresetInfo,
} from "./config.js";
import { requestJson } from "./http.js";

let currentChat: ProviderModelConfig[] = [];
let lastPresets: PresetInfo[] | undefined;

const OPENROUTER_USER_MODELS_TIMEOUT_MS = 15_000;

function openrouterProvider(): Provider {
	const provider = builtinProviders().find((item) => item.id === "openrouter");
	if (!provider) throw new Error("OpenRouter provider is not available");
	return provider as Provider;
}

function perMillion(value: unknown, fallback: number): number {
	const text = typeof value === "string" ? value : value == null ? "" : String(value);
	const perToken = Number.parseFloat(text);
	return perToken >= 0 ? Number((perToken * 1_000_000).toFixed(6)) : fallback;
}

function openRouterCost(pricing: Record<string, unknown>): Record<string, unknown> {
	const base = {
		input: perMillion(pricing.prompt, 0),
		output: perMillion(pricing.completion, 0),
		cacheRead: perMillion(pricing.input_cache_read, 0),
		cacheWrite: perMillion(pricing.input_cache_write, 0),
	};
	const overrides = Array.isArray(pricing.overrides) ? pricing.overrides : [];
	const tiers = overrides.flatMap((raw) => {
		const override = raw as Record<string, unknown>;
		if (
			override.min_prompt_tokens === undefined ||
			override.utc_start !== undefined ||
			override.utc_end !== undefined ||
			override.utc_days !== undefined
		) {
			return [];
		}
		return [
			{
				inputTokensAbove: override.min_prompt_tokens,
				input: perMillion(override.prompt, base.input),
				output: perMillion(override.completion, base.output),
				cacheRead: perMillion(override.input_cache_read, base.cacheRead),
				cacheWrite: perMillion(override.input_cache_write, base.cacheWrite),
			},
		];
	});
	return tiers.length > 0 ? { ...base, tiers } : base;
}

async function personalizeOpenRouterCatalog(
	catalog: readonly unknown[],
	context: RefreshModelsContext,
): Promise<readonly unknown[]> {
	const key = credentialKey(context);
	if (!key) return catalog;
	const response = await fetch(`${(context.baseUrl ?? BASE_URL).replace(/\/+$/, "")}/models/user`, {
		headers: { accept: "application/json", authorization: `Bearer ${key}` },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(OPENROUTER_USER_MODELS_TIMEOUT_MS)]),
	});
	if (response.status === 401 || response.status === 403 || response.status === 404) return catalog;
	if (!response.ok) throw new Error(`OpenRouter model list request failed: ${response.status}`);
	const body: unknown = await response.json();
	if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
		throw new Error("Invalid OpenRouter model list response");
	}
	const allowed = new Map<string, Record<string, unknown>>();
	for (const raw of body.data) {
		if (typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string") {
			allowed.set(raw.id, raw as Record<string, unknown>);
		}
	}
	return catalog.flatMap((raw) => {
		const model = raw as Record<string, unknown>;
		const type = model.type;
		if (type && type !== "chat") return [raw];
		const entry = allowed.get(String(model.id));
		if (!entry) return [];
		const topProvider = (entry.top_provider ?? {}) as Record<string, unknown>;
		const pricing = entry.pricing as Record<string, unknown> | undefined;
		return [
			{
				...model,
				contextWindow: topProvider.context_length || entry.context_length || model.contextWindow,
				maxTokens: topProvider.max_completion_tokens || model.maxTokens,
				cost: pricing ? openRouterCost(pricing) : model.cost,
			},
		];
	});
}

function credentialKey(context: RefreshModelsContext): string | undefined {
	const credential = context.credential;
	if (!credential) return undefined;
	if (credential.type === "oauth") return credential.access?.trim() || undefined;
	return credential.key?.trim() || undefined;
}

/** Fetch the account presets. The result is undefined when no key is present. */
export async function fetchPresets(context: RefreshModelsContext): Promise<PresetInfo[] | undefined> {
	const key = credentialKey(context);
	if (!key) return undefined;
	const baseUrl = context.baseUrl ?? BASE_URL;
	const listRaw = await requestJson<unknown>("GET", "/presets", {
		baseUrl,
		timeoutMs: REQUEST_TIMEOUT_MS,
		signal: context.signal,
		key,
	});
	const summaries = parsePresetList(listRaw);
	const presets: PresetInfo[] = [];
	for (const summary of summaries) {
		const detailRaw = await requestJson<unknown>("GET", `/presets/${encodeURIComponent(summary.slug)}`, {
			baseUrl,
			timeoutMs: REQUEST_TIMEOUT_MS,
			signal: context.signal,
			key,
		});
		presets.push(parsePresetDetail(detailRaw) ?? summary);
	}
	return presets;
}

/** Create the OpenRouter provider with routing settings applied to its catalog. */
export function createOpenRouterProvider(): Provider {
	const base = openrouterProvider();

	if (!currentChat.length) {
		try {
			currentChat = base.getModels() as unknown as ProviderModelConfig[];
		} catch {
			currentChat = [];
		}
	}

	const nonChatModels = (): unknown[] => {
		try {
			const all = base.getAllModels?.() ?? base.getModels();
			return all.filter((model) => {
				const type = (model as { type?: string }).type;
				return Boolean(type && type !== "chat");
			});
		} catch {
			return [];
		}
	};

	const provider: Provider = {
		id: PROVIDER,
		name: base.name,
		baseUrl: base.baseUrl,
		headers: base.headers,
		auth: base.auth,
		getModels: () => currentChat as never,
		getAllModels: () => [...nonChatModels(), ...currentChat] as never,
		refreshModelsAuth: base.refreshModelsAuth,
		filterModels: base.filterModels ? (models, credential) => base.filterModels!(models as never, credential) as never : undefined,
		filterAllModels: base.filterAllModels
			? (models, credential) => base.filterAllModels!(models as never, credential) as never
			: undefined,
		stream: (model, context, options) => base.stream(model as never, context, options as never),
		streamSimple: (model, context, options) => base.streamSimple(model as never, context, options),
		fetchDeferred: base.fetchDeferred
			? (model, handle, options) => base.fetchDeferred!(model as never, handle, options as never)
			: undefined,
		cancelDeferred: base.cancelDeferred ? (model, handle, options) => base.cancelDeferred!(model as never, handle, options as never) : undefined,
		generateImages: base.generateImages ? (model, context, options) => base.generateImages!(model as never, context, options) : undefined,
		classify: base.classify ? (model, context, options) => base.classify!(model as never, context, options) : undefined,
		async refreshModels(context) {
			const config = await loadConfig();
			let synthesized: ProviderModelConfig[];

			if (context.allowNetwork) {
				const catalog = await personalizeOpenRouterCatalog(base.getModels(), context);
				let presets = lastPresets ?? [];
				try {
					const fetched = await fetchPresets(context);
					if (fetched !== undefined) {
						presets = fetched;
						lastPresets = fetched;
					}
				} catch {
					// Keep the last successful preset list.
				}
				const storedChat = (context.stored?.models ?? []) as unknown as ProviderModelConfig[];
				const withStored = mergeStoredChatModels(catalog as unknown as ProviderModelConfig[], storedChat);
				const merged = mergeStoredChatModels(withStored, currentChat);
				synthesized = synthesizeModels(merged, presets, config);
			} else {
				const stored = (context.stored?.models ?? []) as unknown as ProviderModelConfig[];
				const presetModels = stored.filter((model) => model.id.startsWith("@preset/"));
				if (lastPresets === undefined && presetModels.length) {
					lastPresets = presetModels.map((model) => ({
						slug: model.id.slice("@preset/".length),
						name: model.name,
					}));
				}
				const storedChat = stored.filter((model) => {
					if (model.id.startsWith("@preset/")) return false;
					const type = (model as { type?: string }).type;
					return !type || type === "chat";
				});
				const reapplied = reapplyStoredModels(storedChat, config);
				const generated = synthesizeModels(reapplied, lastPresets ?? [], config);
				const storedPresetById = new Map(presetModels.map((model) => [model.id, model]));
				synthesized = generated.map((model) => storedPresetById.get(model.id) ?? model);
				for (const presetModel of presetModels) {
					if (!synthesized.some((model) => model.id === presetModel.id)) synthesized.push(presetModel);
				}
			}

			const chat = synthesized.map((model) => {
				const loose = model as unknown as { provider?: string; api?: string; baseUrl?: string };
				return {
					...model,
					provider: loose.provider ?? PROVIDER,
					api: loose.api ?? "openai-completions",
					baseUrl: loose.baseUrl ?? BASE_URL,
				};
			}) as unknown as ProviderModelConfig[];
			const allModels = [...nonChatModels(), ...chat] as never;

			// Set the catalog directly. A publish can drop when a newer refresh
			// supersedes this one before the queued publication runs.
			currentChat = chat;
			await context.publish({
				persist: { models: allModels, checkedAt: Date.now() },
				update: () => {
					currentChat = chat;
				},
			});
		},
	};

	return provider;
}
