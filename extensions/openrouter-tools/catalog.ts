/**
 * OpenRouter provider wrapper. The catalog that the wrapper returns carries
 * the routing suffix, provider pin, and service tier from settings. The base
 * provider still owns auth and request dispatch.
 */
import type { Provider, RefreshModelsContext } from "@earendil-works/pi-ai/models";
import { openrouterProvider, personalizeOpenRouterCatalog } from "@earendil-works/pi-ai/providers/openrouter";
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
