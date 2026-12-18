/**
 * The /model-fixes configuration menu: guard switches, classifier model
 * pickers, limits, and prompt texts. Every change saves settings.json.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_CONFIG,
	HEADED_FLAG_VALUES,
	HEADLESS_VALUES,
	MAX_TIMEOUT_MS,
	STAGE_FAILURE_VALUES,
	clearClassifierOverride,
	loadStoredConfig,
	saveConfig,
	sessionKey,
	type ClassifierCriteria,
	type ImageGuardConfig,
	type ModelFixesConfig,
	type StopGuardConfig,
	type ToolGuardConfig,
} from "./config.js";
import { searchableList, type ListRow } from "./searchable-list.js";

export type { ListRow };

/** The sentinel row that asks for a typed model reference. */
export const CUSTOM_MODEL = "__custom_model__";

/** Collapse whitespace and cut a long text for a one-line row label. */
export function clip(text: string, max = 56): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

/** Show a provider and model id as `provider/model`. */
export function modelLabel(provider: string, model: string): string {
	if (!provider.trim() || !model.trim()) return "(not set)";
	return `${provider}/${model}`;
}

/** Split a `provider/model` reference. Return undefined when it has no model. */
export function parseModelRef(ref: string): { provider: string; model: string } | undefined {
	const index = ref.indexOf("/");
	if (index <= 0 || index >= ref.length - 1) return undefined;
	const provider = ref.slice(0, index).trim();
	const model = ref.slice(index + 1).trim();
	if (!provider || !model) return undefined;
	return { provider, model };
}

/** Rows for the classifier model picker, sorted, plus the custom row. */
export function classifierRows(models: readonly { provider: string; id: string }[]): ListRow[] {
	const seen = new Set<string>();
	const rows: ListRow[] = [];
	for (const model of models) {
		const value = modelLabel(model.provider, model.id);
		if (seen.has(value)) continue;
		seen.add(value);
		rows.push({ value, label: value });
	}
	rows.sort((left, right) => left.label.localeCompare(right.label));
	rows.push({ value: CUSTOM_MODEL, label: "Custom model…" });
	return rows;
}

function onOff(value: boolean): string {
	return value ? "on" : "off";
}

/** Show one row list and return the picked value, or undefined on cancel. */
async function selectRow(
	ctx: ExtensionCommandContext,
	title: string,
	rows: readonly ListRow[],
): Promise<string | undefined> {
	return searchableList(ctx, title, rows);
}

/** Pick one classifier model from the catalog, or type a reference. */
export async function pickModel(
	ctx: ExtensionCommandContext,
	title: string,
	current: string,
): Promise<{ provider: string; model: string } | undefined> {
	let models: readonly { provider: string; id: string }[] = [];
	const registry = ctx.modelRegistry as unknown as {
		getAvailableOfType?: (type: string) => Promise<readonly { provider: string; id: string }[]>;
		getModelsOfType?: (type: string) => readonly { provider: string; id: string }[];
	};
	if (typeof registry.getAvailableOfType === "function") {
		try {
			models = await registry.getAvailableOfType("classifier");
		} catch {
			models = [];
		}
	} else if (typeof registry.getModelsOfType === "function") {
		models = registry.getModelsOfType("classifier");
	}
	const picked = await selectRow(ctx, title, classifierRows(models));
	if (picked === undefined) return undefined;
	if (picked === CUSTOM_MODEL) {
		const typed = await ctx.ui.input(title, current);
		if (typed === undefined || !typed.trim()) return undefined;
		const ref = parseModelRef(typed.trim());
		if (!ref) {
			ctx.ui.notify(`Model reference must look like provider/model.`, "warning");
			return undefined;
		}
		return ref;
	}
	return parseModelRef(picked);
}

/** Save the menu config and report a write error without closing the menu. */
async function saveMenuConfig(ctx: ExtensionCommandContext, config: ModelFixesConfig): Promise<boolean> {
	try {
		await saveConfig(config);
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Could not save settings: ${message} The change was not applied.`, "warning");
		return false;
	}
}

async function editEnabled(
	ctx: ExtensionCommandContext,
	title: string,
	value: boolean,
): Promise<boolean | undefined> {
	const picked = await ctx.ui.select(title, ["on", "off"]);
	if (picked === undefined) return undefined;
	return picked === "on";
}

/** Pick one value from a fixed list. */
async function editOption<T extends string>(
	ctx: ExtensionCommandContext,
	title: string,
	values: readonly T[],
	current: T,
): Promise<T | undefined> {
	const picked = await ctx.ui.select(title, [...values]);
	if (picked === undefined) return undefined;
	return (values as readonly string[]).includes(picked) ? (picked as T) : undefined;
}

async function editNumberValue(
	ctx: ExtensionCommandContext,
	title: string,
	current: number,
	accept: (value: number) => boolean,
	message: string,
): Promise<number | undefined> {
	const typed = await ctx.ui.input(title, String(current));
	if (typed === undefined) return undefined;
	const trimmed = typed.trim();
	if (!trimmed) return undefined;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || !accept(parsed)) {
		ctx.ui.notify(message, "warning");
		return undefined;
	}
	return parsed;
}

async function editTimeoutValue(
	ctx: ExtensionCommandContext,
	title: string,
	current: number,
): Promise<number | undefined> {
	const value = await editNumberValue(
		ctx,
		title,
		current,
		(candidate) => Number.isInteger(candidate) && candidate > 0,
		"Timeout must be a whole number above zero.",
	);
	if (value === undefined) return undefined;
	if (value > MAX_TIMEOUT_MS) {
		ctx.ui.notify(`Timeout clamped to ${MAX_TIMEOUT_MS} ms.`, "warning");
		return MAX_TIMEOUT_MS;
	}
	return value;
}

async function editTextValue(
	ctx: ExtensionCommandContext,
	title: string,
	current: string,
	fallback: string,
): Promise<string | undefined> {
	const edited = await ctx.ui.editor(title, current);
	if (edited === undefined) return undefined;
	const trimmed = edited.trim();
	if (!trimmed) {
		ctx.ui.notify("Text cleared. The default text applies.", "info");
		return fallback;
	}
	return trimmed;
}

async function editCriteria(
	ctx: ExtensionCommandContext,
	title: string,
	current: ClassifierCriteria,
	fallback: ClassifierCriteria,
): Promise<ClassifierCriteria | undefined> {
	const rows: ListRow[] = [
		{ value: "true", label: `true: ${clip(current.true)}` },
		{ value: "false", label: `false: ${clip(current.false)}` },
		{ value: "back", label: "Back" },
	];
	const picked = await selectRow(ctx, title, rows);
	if (picked === undefined || picked === "back") return undefined;
	const side = picked === "true" ? "true" : "false";
	const edited = await editTextValue(ctx, `${title} (${side})`, current[side], fallback[side]);
	if (edited === undefined) return undefined;
	return { ...current, [side]: edited };
}

async function editStopGuard(
	ctx: ExtensionCommandContext,
	config: ModelFixesConfig,
): Promise<ModelFixesConfig> {
	let current: StopGuardConfig = config.stopGuard;
	let clearOverride = false;
	const rows = (): ListRow[] => [
		{ value: "enabled", label: `Enabled: ${onOff(current.enabled)}` },
		{ value: "model", label: `Model: ${modelLabel(current.provider, current.model)}` },
		{ value: "max", label: `Max continuations: ${current.maxContinuations}` },
		{ value: "timeout", label: `Timeout: ${current.timeoutMs} ms` },
		{ value: "question", label: `Question: ${clip(current.question)}` },
		{ value: "criteria", label: `Criteria: true ${clip(current.criteria.true, 24)} | false ${clip(current.criteria.false, 24)}` },
		{ value: "nudge", label: `Nudge: ${clip(current.nudge)}` },
		{ value: "guideline", label: `Guideline: ${clip(current.guideline)}` },
		{ value: "back", label: "Back" },
	];
	while (true) {
		const choice = await selectRow(ctx, "Stop guard", rows());
		if (choice === undefined || choice === "back") return { ...config, stopGuard: current };
		const previous = current;
		const before = JSON.stringify(current);
		clearOverride = false;
		if (choice === "enabled") {
			const value = await editEnabled(ctx, "Stop guard enabled", current.enabled);
			if (value !== undefined) current = { ...current, enabled: value };
		} else if (choice === "model") {
			const picked = await pickModel(ctx, "Stop guard classifier", modelLabel(current.provider, current.model));
			if (picked) {
				current = { ...current, provider: picked.provider, model: picked.model };
				clearOverride = true;
			}
		} else if (choice === "max") {
			const value = await editNumberValue(
				ctx,
				"Max continuations (1-500)",
				current.maxContinuations,
				(candidate) => Number.isInteger(candidate) && candidate >= 1 && candidate <= 500,
				"Max continuations must be a whole number from 1 to 500.",
			);
			if (value !== undefined) current = { ...current, maxContinuations: value };
		} else if (choice === "timeout") {
			const value = await editTimeoutValue(ctx, "Stop guard timeout in milliseconds", current.timeoutMs);
			if (value !== undefined) current = { ...current, timeoutMs: value };
		} else if (choice === "question") {
			const value = await editTextValue(
				ctx,
				"Stop guard question",
				current.question,
				DEFAULT_CONFIG.stopGuard.question,
			);
			if (value !== undefined) current = { ...current, question: value };
		} else if (choice === "criteria") {
			const value = await editCriteria(
				ctx,
				"Stop guard criteria",
				current.criteria,
				DEFAULT_CONFIG.stopGuard.criteria,
			);
			if (value) current = { ...current, criteria: value };
		} else if (choice === "nudge") {
			const value = await editTextValue(ctx, "Stop guard nudge", current.nudge, DEFAULT_CONFIG.stopGuard.nudge);
			if (value !== undefined) current = { ...current, nudge: value };
		} else if (choice === "guideline") {
			const value = await editTextValue(
				ctx,
				"Stop guard guideline",
				current.guideline,
				DEFAULT_CONFIG.stopGuard.guideline,
			);
			if (value !== undefined) current = { ...current, guideline: value };
		}
		if (JSON.stringify(current) !== before) {
			const next = { ...config, stopGuard: current };
			if (await saveMenuConfig(ctx, next)) {
				config = next;
				if (clearOverride) clearClassifierOverride("stopGuard", sessionKey(ctx));
			} else {
				current = previous;
			}
		} else if (clearOverride) {
			clearClassifierOverride("stopGuard", sessionKey(ctx));
		}
	}
}

async function editToolGuard(
	ctx: ExtensionCommandContext,
	config: ModelFixesConfig,
): Promise<ModelFixesConfig> {
	let current: ToolGuardConfig = config.toolGuard;
	let clearOverride = false;
	const rows = (): ListRow[] => [
		{ value: "enabled", label: `Enabled: ${onOff(current.enabled)}` },
		{ value: "model", label: `Model: ${modelLabel(current.provider, current.model)}` },
		{ value: "threshold", label: `Threshold: ${current.threshold}` },
		{ value: "timeout", label: `Timeout: ${current.timeoutMs} ms` },
		{ value: "question", label: `Question: ${clip(current.question)}` },
		{ value: "criteria", label: `Criteria: true ${clip(current.criteria.true, 24)} | false ${clip(current.criteria.false, 24)}` },
		{ value: "transcript-question", label: `Transcript question: ${clip(current.transcriptQuestion)}` },
		{
			value: "transcript-criteria",
			label: `Transcript criteria: true ${clip(current.transcriptCriteria.true, 24)} | false ${clip(current.transcriptCriteria.false, 24)}`,
		},
		{ value: "stage1-failure", label: `Stage 1 failure: ${current.stage1Failure}` },
		{ value: "stage2-failure", label: `Stage 2 failure: ${current.stage2Failure}` },
		{ value: "headed-flag", label: `Headed flag: ${current.headedFlag}` },
		{ value: "headless-failure", label: `Headless failure: ${current.headlessFailure}` },
		{ value: "headless-flag", label: `Headless flag: ${current.headlessFlag}` },
		{ value: "back", label: "Back" },
	];
	while (true) {
		const choice = await selectRow(ctx, "Tool guard", rows());
		if (choice === undefined || choice === "back") return { ...config, toolGuard: current };
		const previous = current;
		const before = JSON.stringify(current);
		clearOverride = false;
		if (choice === "enabled") {
			const value = await editEnabled(ctx, "Tool guard enabled", current.enabled);
			if (value !== undefined) current = { ...current, enabled: value };
		} else if (choice === "model") {
			const picked = await pickModel(ctx, "Tool guard classifier", modelLabel(current.provider, current.model));
			if (picked) {
				current = { ...current, provider: picked.provider, model: picked.model };
				clearOverride = true;
			}
		} else if (choice === "threshold") {
			const value = await editNumberValue(
				ctx,
				"Threshold (0 to 1)",
				current.threshold,
				(candidate) => candidate >= 0 && candidate <= 1,
				"Threshold must be a number from 0 to 1.",
			);
			if (value !== undefined) current = { ...current, threshold: value };
		} else if (choice === "timeout") {
			const value = await editTimeoutValue(ctx, "Timeout in milliseconds", current.timeoutMs);
			if (value !== undefined) current = { ...current, timeoutMs: value };
		} else if (choice === "question") {
			const value = await editTextValue(
				ctx,
				"Tool guard question",
				current.question,
				DEFAULT_CONFIG.toolGuard.question,
			);
			if (value !== undefined) current = { ...current, question: value };
		} else if (choice === "criteria") {
			const value = await editCriteria(
				ctx,
				"Tool guard criteria",
				current.criteria,
				DEFAULT_CONFIG.toolGuard.criteria,
			);
			if (value) current = { ...current, criteria: value };
		} else if (choice === "transcript-question") {
			const value = await editTextValue(
				ctx,
				"Tool guard transcript question",
				current.transcriptQuestion,
				DEFAULT_CONFIG.toolGuard.transcriptQuestion,
			);
			if (value !== undefined) current = { ...current, transcriptQuestion: value };
		} else if (choice === "transcript-criteria") {
			const value = await editCriteria(
				ctx,
				"Tool guard transcript criteria",
				current.transcriptCriteria,
				DEFAULT_CONFIG.toolGuard.transcriptCriteria,
			);
			if (value) current = { ...current, transcriptCriteria: value };
		} else if (choice === "stage1-failure") {
			const value = await editOption(ctx, "Stage 1 failure", STAGE_FAILURE_VALUES, current.stage1Failure);
			if (value !== undefined) current = { ...current, stage1Failure: value };
		} else if (choice === "stage2-failure") {
			const value = await editOption(ctx, "Stage 2 failure", STAGE_FAILURE_VALUES, current.stage2Failure);
			if (value !== undefined) current = { ...current, stage2Failure: value };
		} else if (choice === "headed-flag") {
			const value = await editOption(ctx, "Headed flag", HEADED_FLAG_VALUES, current.headedFlag);
			if (value !== undefined) current = { ...current, headedFlag: value };
		} else if (choice === "headless-failure") {
			const value = await editOption(ctx, "Headless failure", HEADLESS_VALUES, current.headlessFailure);
			if (value !== undefined) current = { ...current, headlessFailure: value };
		} else if (choice === "headless-flag") {
			const value = await editOption(ctx, "Headless flag", HEADLESS_VALUES, current.headlessFlag);
			if (value !== undefined) current = { ...current, headlessFlag: value };
		}
		if (JSON.stringify(current) !== before) {
			const next = { ...config, toolGuard: current };
			if (await saveMenuConfig(ctx, next)) {
				config = next;
				if (clearOverride) clearClassifierOverride("toolGuard", sessionKey(ctx));
			} else {
				current = previous;
			}
		} else if (clearOverride) {
			clearClassifierOverride("toolGuard", sessionKey(ctx));
		}
	}
}

async function editImageGuard(
	ctx: ExtensionCommandContext,
	config: ModelFixesConfig,
): Promise<ModelFixesConfig> {
	let current: ImageGuardConfig = config.imageGuard;
	const rows = (): ListRow[] => [
		{ value: "enabled", label: `Enabled: ${onOff(current.enabled)}` },
		{ value: "bytes", label: `Max request bytes: ${current.maxRequestBytes}` },
		{ value: "back", label: "Back" },
	];
	while (true) {
		const choice = await selectRow(ctx, "Image guard", rows());
		if (choice === undefined || choice === "back") return { ...config, imageGuard: current };
		const previous = current;
		const before = JSON.stringify(current);
		if (choice === "enabled") {
			const value = await editEnabled(ctx, "Image guard enabled", current.enabled);
			if (value !== undefined) current = { ...current, enabled: value };
		} else if (choice === "bytes") {
			const value = await editNumberValue(
				ctx,
				"Max request bytes",
				current.maxRequestBytes,
				(candidate) => Number.isInteger(candidate) && candidate > 0,
				"Max request bytes must be a whole number above zero.",
			);
			if (value !== undefined) current = { ...current, maxRequestBytes: value };
		}
		if (JSON.stringify(current) !== before) {
			const next = { ...config, imageGuard: current };
			if (await saveMenuConfig(ctx, next)) config = next;
			else current = previous;
		}
	}
}

/** One-line summary used when the session has no UI. */
export function summaryText(config: ModelFixesConfig): string {
	return [
		"Model fixes",
		`Stop guard: ${onOff(config.stopGuard.enabled)} (${modelLabel(config.stopGuard.provider, config.stopGuard.model)}, max ${config.stopGuard.maxContinuations} continuations)`,
		`Tool guard: ${onOff(config.toolGuard.enabled)} (${modelLabel(config.toolGuard.provider, config.toolGuard.model)}, threshold ${config.toolGuard.threshold}, timeout ${config.toolGuard.timeoutMs} ms, stage 1 failure ${config.toolGuard.stage1Failure}, stage 2 failure ${config.toolGuard.stage2Failure}, headed flag ${config.toolGuard.headedFlag}, headless failure ${config.toolGuard.headlessFailure}, headless flag ${config.toolGuard.headlessFlag})`,
		`Image guard: ${onOff(config.imageGuard.enabled)} (max request bytes ${config.imageGuard.maxRequestBytes})`,
	].join("\n");
}

/** Run the /model-fixes command. */
export async function runModelFixesCommand(ctx: ExtensionCommandContext): Promise<void> {
	let config = await loadStoredConfig();
	if (!ctx.hasUI) {
		ctx.ui.notify(summaryText(config));
		return;
	}
	while (true) {
		const rows: ListRow[] = [
			{ value: "stop-guard", label: `Stop guard: ${onOff(config.stopGuard.enabled)}` },
			{ value: "tool-guard", label: `Tool guard: ${onOff(config.toolGuard.enabled)}` },
			{ value: "image-guard", label: `Image guard: ${onOff(config.imageGuard.enabled)}` },
			{ value: "done", label: "Done" },
		];
		const choice = await selectRow(ctx, "Model fixes", rows);
		if (choice === undefined || choice === "done") return;
		if (choice === "stop-guard") config = await editStopGuard(ctx, config);
		else if (choice === "tool-guard") config = await editToolGuard(ctx, config);
		else if (choice === "image-guard") config = await editImageGuard(ctx, config);
	}
}

export { DEFAULT_CONFIG };
