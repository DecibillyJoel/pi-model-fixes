/**
 * Provider-agnostic discovery of a classifier (decision) model. The guards name
 * a provider and model. When that pair is empty, or pi cannot resolve it, this
 * module searches every classifier model pi reports and picks one in a fixed
 * preference order. It runs on session start and warns the user.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	clearClassifierOverrides,
	loadConfig,
	loadStoredConfig,
	saveConfig,
	sessionKey,
	setClassifierOverride,
	type ModelFixesConfig,
} from "./config.js";
import { filterItems } from "./searchable-list.js";

/** One classifier model as the registry reports it. */
export interface ClassifierCandidate {
	provider: string;
	id: string;
}

/** Preference order for ties between models with the same match quality. */
const PROVIDER_ORDER = ["typesafe", "openrouter", "vercel-ai-gateway", "opencode", "opencode-go", "radius"];

function rank(provider: string): number {
	const index = PROVIDER_ORDER.indexOf(provider);
	return index < 0 ? PROVIDER_ORDER.length : index;
}

function byPreference(left: ClassifierCandidate, right: ClassifierCandidate): number {
	return rank(left.provider) - rank(right.provider) || left.id.localeCompare(right.id);
}

/** Run the same fuzzy filter that the picker uses, then map back to candidates. */
function fuzzy(rows: readonly ClassifierCandidate[], query: string): ClassifierCandidate[] {
	const items = rows.map((row) => ({ value: `${row.provider}/${row.id}`, label: `${row.provider}/${row.id}` }));
	const matched = new Set(filterItems(items, query).map((item) => item.value));
	return rows.filter((row) => matched.has(`${row.provider}/${row.id}`));
}

/** Pick one classifier model from the candidates, or undefined when empty. */
export function pickClassifier(rows: readonly ClassifierCandidate[]): ClassifierCandidate | undefined {
	const usable = rows.filter(
		(row) =>
			typeof row?.provider === "string" &&
			row.provider.trim() !== "" &&
			typeof row?.id === "string" &&
			row.id.trim() !== "",
	);
	if (usable.length === 0) return undefined;

	// 1. jev-latest: an exact id or a path ending in /jev-latest.
	const exact = usable.filter((row) => row.id === "jev-latest" || row.id.endsWith("/jev-latest"));
	if (exact.length > 0) return [...exact].sort(byPreference)[0];

	// 2. a fuzzy match on jev-latest.
	const fuzzyLatest = fuzzy(usable, "jev-latest");
	if (fuzzyLatest.length > 0) return [...fuzzyLatest].sort(byPreference)[0];

	// 3. any id that names jev.
	const named = usable.filter((row) => /jev/i.test(row.id));
	if (named.length > 0) return [...named].sort(byPreference)[0];

	// 4. a fuzzy match on jev.
	const fuzzyJev = fuzzy(usable, "jev");
	if (fuzzyJev.length > 0) return [...fuzzyJev].sort(byPreference)[0];

	// 5. any classifier model at all.
	return [...usable].sort(byPreference)[0];
}

/** Read every classifier model pi can offer, credentials first. */
async function listCandidates(ctx: ExtensionContext): Promise<ClassifierCandidate[]> {
	const registry = ctx.modelRegistry as unknown as {
		getAvailableOfType?: (type: string) => Promise<readonly ClassifierCandidate[]>;
		getModelsOfType?: (type: string) => readonly ClassifierCandidate[];
	};
	let models: readonly ClassifierCandidate[] = [];
	if (typeof registry.getAvailableOfType === "function") {
		try {
			models = await registry.getAvailableOfType("classifier");
		} catch {
			models = [];
		}
	} else if (typeof registry.getModelsOfType === "function") {
		models = registry.getModelsOfType("classifier");
	}
	return [...models];
}

/** A setting that names a classifier, paired with its guard name. */
interface GuardView {
	label: string;
	key: "stopGuard" | "toolGuard";
	enabled: boolean;
	provider: string;
	model: string;
}

function guardViews(config: ModelFixesConfig): GuardView[] {
	return [
		{
			label: "Stop guard",
			key: "stopGuard",
			enabled: config.stopGuard.enabled,
			provider: config.stopGuard.provider,
			model: config.stopGuard.model,
		},
		{
			label: "Tool guard",
			key: "toolGuard",
			enabled: config.toolGuard.enabled,
			provider: config.toolGuard.provider,
			model: config.toolGuard.model,
		},
	];
}

/** Attempts to wait for provider extensions to expose their models. */
const DISCOVERY_ATTEMPTS = 8;
const DISCOVERY_DELAY_MS = 500;

/** Resolve the configured classifier, retrying while provider extensions load. */
async function missingGuards(ctx: ExtensionContext, guards: GuardView[]): Promise<GuardView[]> {
	let missing = unresolved(ctx, guards);
	let waiting = await waitingGuards(ctx, missing);
	for (let attempt = 1; waiting.length > 0 && attempt < DISCOVERY_ATTEMPTS; attempt += 1) {
		await new Promise((resolve) => setTimeout(resolve, DISCOVERY_DELAY_MS));
		missing = unresolved(ctx, guards);
		waiting = await waitingGuards(ctx, missing);
	}
	return missing;
}

function unresolved(ctx: ExtensionContext, guards: GuardView[]): GuardView[] {
	return guards.filter(
		(guard) =>
			guard.provider === "" ||
			guard.model === "" ||
			ctx.modelRegistry.findOfType("classifier", guard.provider, guard.model) === undefined,
	);
}

/** Guards that still must wait for provider extensions to expose their models. */
async function waitingGuards(ctx: ExtensionContext, guards: GuardView[]): Promise<GuardView[]> {
	const waiting: GuardView[] = [];
	for (const guard of guards) {
		if (guard.provider !== "" && guard.model !== "") {
			waiting.push(guard);
			continue;
		}
		const candidates = await listCandidates(ctx);
		const scoped = guard.provider === "" ? candidates : candidates.filter((row) => row.provider === guard.provider);
		if (scoped.length === 0) waiting.push(guard);
	}
	return waiting;
}

/** Fill every enabled guard that names no model or an unavailable model. */
export async function discoverClassifiers(ctx: ExtensionContext): Promise<void> {
	const session = sessionKey(ctx);
	clearClassifierOverrides(session);
	const config = await loadConfig(session);
	const guards = guardViews(config).filter((guard) => guard.enabled);
	if (guards.length === 0) return;

	const missing = await missingGuards(ctx, guards);
	if (missing.length === 0) return;

	const candidates = await listCandidates(ctx);
	const updates: Array<{ key: "stopGuard" | "toolGuard"; provider: string; model: string }> = [];
	for (const guard of missing) {
		const scoped = guard.provider === "" ? candidates : candidates.filter((row) => row.provider === guard.provider);
		const picked = pickClassifier(scoped);
		if (picked === undefined) {
			const where = guard.provider === "" ? "" : ` on ${guard.provider}`;
			ctx.ui.notify(
				`${guard.label} found no decision model${where}. Set one through /model-fixes. The guard stays idle.`,
				"warning",
			);
			continue;
		}
		const label = `${picked.provider}/${picked.id}`;
		const empty = guard.provider === "" || guard.model === "";
		if (empty) {
			updates.push({ key: guard.key, provider: picked.provider, model: picked.id });
			ctx.ui.notify(`${guard.label} classifier was empty. Set it to ${label}.`, "warning");
		} else {
			setClassifierOverride(guard.key, picked.provider, picked.id, session);
			ctx.ui.notify(
				`${guard.label} classifier ${guard.provider}/${guard.model} was not found. Using ${label} for this session. Set a new model through /model-fixes to keep it.`,
				"warning",
			);
		}
	}
	if (updates.length > 0) {
		try {
			let next: ModelFixesConfig = await loadStoredConfig();
			for (const update of updates) {
				if (update.key === "stopGuard") {
					next = { ...next, stopGuard: { ...next.stopGuard, provider: update.provider, model: update.model } };
				} else {
					next = { ...next, toolGuard: { ...next.toolGuard, provider: update.provider, model: update.model } };
				}
			}
			await saveConfig(next);
		} catch (error) {
			ctx.ui.notify(
				`Classifier settings were not saved: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
		}
	}
}

/** Register the session-start discovery hook. */
export default function registerClassifierDiscovery(pi: ExtensionAPI): void {
	pi.on("session_start", async (_event, ctx) => {
		await discoverClassifiers(ctx);
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		clearClassifierOverrides(sessionKey(ctx));
	});
}
