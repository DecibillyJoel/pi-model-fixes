/**
 * Settings and limits for the model-fix guards. This is the leaf module: it
 * imports no other module here.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	DEFAULT_MAX_CONTINUATIONS,
	clampContinuationLimit,
	STOP_GUARD_CRITERIA,
	STOP_GUARD_GUIDELINE,
	STOP_GUARD_NUDGE,
	STOP_GUARD_QUESTION,
} from "./stop-gate.js";
import {
	DEFAULT_TOOL_GUARD_THRESHOLD,
	DEFAULT_TOOL_GUARD_TIMEOUT_MS,
	TOOL_GUARD_CRITERIA,
	TOOL_GUARD_QUESTION,
	TOOL_GUARD_TRANSCRIPT_CRITERIA,
	TOOL_GUARD_TRANSCRIPT_QUESTION,
	clampThreshold,
} from "./tool-gate.js";

/** The pi agent directory. PI_CODING_AGENT_DIR wins, as it does in pi itself. */
export const AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
export const SETTINGS_PATH = join(AGENT_DIR, "settings.json");

/**
 * Per-image resize profile. The value bounds one image, not one request. pi
 * normally allows a single image's base64 payload to reach 4.5 MiB, so the
 * resizer needs a lower value to keep the whole body under the request cap.
 */
export const DEFAULT_IMAGE_RESIZE = {
	maxWidth: 2000,
	maxHeight: 2000,
	maxBytes: 4_000_000,
	jpegQuality: 80,
} as const;

/** Whole-request cap used when the model declares none. */
export const PROVIDER_MAX_REQUEST_BYTES = 4_500_000;
/** Reserve room for JSON framing, the system prompt, tool schemas, and UTF-8 expansion. */
export const SAFETY_MARGIN_BYTES = 300_000;
/** Always leave at least this much room for the newest message's images. */
export const MIN_IMAGE_BUDGET_BYTES = 150_000;
/** Do not resize an image that is already at or below its share of the budget. */
export const PER_IMAGE_FLOOR_BYTES = 20_000;

/** The two criteria strings that go with a yes-or-no classifier question. */
export interface ClassifierCriteria {
	true: string;
	false: string;
}

/** Provider and model the stop guard asks, and its prompt texts. */
export interface StopGuardConfig {
	enabled: boolean;
	provider: string;
	model: string;
	maxContinuations: number;
	timeoutMs: number;
	question: string;
	criteria: ClassifierCriteria;
	nudge: string;
	guideline: string;
}

/** Limits of the image request guard. */
export interface ImageGuardConfig {
	enabled: boolean;
	maxRequestBytes: number;
}

/** Values for the stage 1 failure action. */
export const STAGE_FAILURE_VALUES = ["warn", "prompt", "deny"] as const;
/** Values for the headed flag action. */
export const HEADED_FLAG_VALUES = ["prompt", "warn", "abort"] as const;
/** Values for the headless actions. */
export const HEADLESS_VALUES = ["warn", "abort"] as const;

/** What the guard does when a stage cannot run. */
export type StageFailure = (typeof STAGE_FAILURE_VALUES)[number];
/** What the guard does when a headed session flags the call. */
export type HeadedFlag = (typeof HEADED_FLAG_VALUES)[number];
/** What the guard does when a headless session flags the call or fails. */
export type HeadlessAction = (typeof HEADLESS_VALUES)[number];

/** Read one option value from a fixed list, else the fallback. */
function option<T extends string>(value: unknown, values: readonly T[], fallback: T): T {
	return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Provider and model the tool guard asks, its prompt texts, and when it asks the user. */
export interface ToolGuardConfig {
	enabled: boolean;
	provider: string;
	model: string;
	threshold: number;
	timeoutMs: number;
	question: string;
	criteria: ClassifierCriteria;
	transcriptQuestion: string;
	transcriptCriteria: ClassifierCriteria;
	stage1Failure: StageFailure;
	stage2Failure: StageFailure;
	headedFlag: HeadedFlag;
	headlessFailure: HeadlessAction;
	headlessFlag: HeadlessAction;
}

export interface ModelFixesConfig {
	stopGuard: StopGuardConfig;
	imageGuard: ImageGuardConfig;
	toolGuard: ToolGuardConfig;
}

export const DEFAULT_CONFIG: ModelFixesConfig = {
	stopGuard: {
		enabled: true,
		provider: "",
		model: "",
		maxContinuations: DEFAULT_MAX_CONTINUATIONS,
		timeoutMs: DEFAULT_TOOL_GUARD_TIMEOUT_MS,
		question: STOP_GUARD_QUESTION,
		criteria: { ...STOP_GUARD_CRITERIA },
		nudge: STOP_GUARD_NUDGE,
		guideline: STOP_GUARD_GUIDELINE,
	},
	imageGuard: {
		enabled: true,
		maxRequestBytes: PROVIDER_MAX_REQUEST_BYTES,
	},
	toolGuard: {
		enabled: true,
		provider: "",
		model: "",
		threshold: DEFAULT_TOOL_GUARD_THRESHOLD,
		timeoutMs: DEFAULT_TOOL_GUARD_TIMEOUT_MS,
		question: TOOL_GUARD_QUESTION,
		criteria: { ...TOOL_GUARD_CRITERIA },
		transcriptQuestion: TOOL_GUARD_TRANSCRIPT_QUESTION,
		transcriptCriteria: { ...TOOL_GUARD_TRANSCRIPT_CRITERIA },
		stage1Failure: "warn",
		stage2Failure: "warn",
		headedFlag: "prompt",
		headlessFailure: "warn",
		headlessFlag: "warn",
	},
};

/** A whole number above zero, else the fallback. */
function positive(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const whole = Math.trunc(value);
	return whole > 0 ? whole : fallback;
}

/** The largest accepted classifier timeout in milliseconds. */
export const MAX_TIMEOUT_MS = 600_000;

/** Clamp one timeout to the range above zero and at most MAX_TIMEOUT_MS. */
export function clampTimeout(value: unknown, fallback = DEFAULT_TOOL_GUARD_TIMEOUT_MS): number {
	return Math.min(positive(value, fallback), MAX_TIMEOUT_MS);
}

/** A non-empty string, else the fallback. */
function text(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** A boolean, else the fallback. */
function flag(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/** Read a criteria object, falling back per side when a side is missing. */
function criteria(value: unknown, fallback: ClassifierCriteria): ClassifierCriteria {
	const record = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
	return {
		true: text(record?.true, fallback.true),
		false: text(record?.false, fallback.false),
	};
}

/** Read one merged config from settings.json without session overrides. */
async function readStoredConfig(): Promise<ModelFixesConfig> {
	let stored: unknown;
	try {
		stored = JSON.parse(await readFile(SETTINGS_PATH, "utf8"));
	} catch {
		return DEFAULT_CONFIG;
	}
	const block = (stored as { modelFixes?: unknown } | undefined)?.modelFixes;
	if (!block || typeof block !== "object") return DEFAULT_CONFIG;
	const stop = (block as { stopGuard?: unknown }).stopGuard as Record<string, unknown> | undefined;
	const image = (block as { imageGuard?: unknown }).imageGuard as Record<string, unknown> | undefined;
	const tool = (block as { toolGuard?: unknown }).toolGuard as Record<string, unknown> | undefined;
	return {
		stopGuard: {
			enabled: flag(stop?.enabled, DEFAULT_CONFIG.stopGuard.enabled),
			provider: text(stop?.provider, DEFAULT_CONFIG.stopGuard.provider),
			model: text(stop?.model, DEFAULT_CONFIG.stopGuard.model),
			maxContinuations: clampContinuationLimit(
				stop?.maxContinuations ?? DEFAULT_CONFIG.stopGuard.maxContinuations,
			),
			timeoutMs: clampTimeout(stop?.timeoutMs, DEFAULT_CONFIG.stopGuard.timeoutMs),
			question: text(stop?.question, DEFAULT_CONFIG.stopGuard.question),
			criteria: criteria(stop?.criteria, DEFAULT_CONFIG.stopGuard.criteria),
			nudge: text(stop?.nudge, DEFAULT_CONFIG.stopGuard.nudge),
			guideline: text(stop?.guideline, DEFAULT_CONFIG.stopGuard.guideline),
		},
		imageGuard: {
			enabled: flag(image?.enabled, DEFAULT_CONFIG.imageGuard.enabled),
			maxRequestBytes: positive(image?.maxRequestBytes, DEFAULT_CONFIG.imageGuard.maxRequestBytes),
		},
		toolGuard: {
			enabled: flag(tool?.enabled, DEFAULT_CONFIG.toolGuard.enabled),
			provider: text(tool?.provider, DEFAULT_CONFIG.toolGuard.provider),
			model: text(tool?.model, DEFAULT_CONFIG.toolGuard.model),
			threshold: clampThreshold(tool?.threshold, DEFAULT_CONFIG.toolGuard.threshold),
			timeoutMs: clampTimeout(tool?.timeoutMs, DEFAULT_CONFIG.toolGuard.timeoutMs),
			question: text(tool?.question, DEFAULT_CONFIG.toolGuard.question),
			criteria: criteria(tool?.criteria, DEFAULT_CONFIG.toolGuard.criteria),
			transcriptQuestion: text(tool?.transcriptQuestion, DEFAULT_CONFIG.toolGuard.transcriptQuestion),
			transcriptCriteria: criteria(tool?.transcriptCriteria, DEFAULT_CONFIG.toolGuard.transcriptCriteria),
			stage1Failure: option(tool?.stage1Failure, STAGE_FAILURE_VALUES, DEFAULT_CONFIG.toolGuard.stage1Failure),
			stage2Failure: option(tool?.stage2Failure, STAGE_FAILURE_VALUES, DEFAULT_CONFIG.toolGuard.stage2Failure),
			headedFlag: option(tool?.headedFlag, HEADED_FLAG_VALUES, DEFAULT_CONFIG.toolGuard.headedFlag),
			headlessFailure: option(tool?.headlessFailure, HEADLESS_VALUES, DEFAULT_CONFIG.toolGuard.headlessFailure),
			headlessFlag: option(tool?.headlessFlag, HEADLESS_VALUES, DEFAULT_CONFIG.toolGuard.headlessFlag),
		},
	};
}

/** Read the `modelFixes` block of settings.json, merged over the defaults. */
export async function loadConfig(session = DEFAULT_SESSION_KEY): Promise<ModelFixesConfig> {
	return applyOverrides(await readStoredConfig(), session);
}

/** Read the stored settings without any session-only classifier override. */
export async function loadStoredConfig(): Promise<ModelFixesConfig> {
	return readStoredConfig();
}

/** Read the whole settings.json object, or an empty object when it is missing. */
async function readSettings(): Promise<Record<string, unknown>> {
	let raw: string;
	try {
		raw = await readFile(SETTINGS_PATH, "utf8");
	} catch (error) {
		if ((error as { code?: unknown }).code === "ENOENT") return {};
		throw error;
	}
	const parsed = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("settings.json must contain a JSON object.");
	}
	return parsed as Record<string, unknown>;
}

/** Store a built-in prompt as an empty string so later upgrades still apply. */
function storedPrompt(value: string, fallback: string): string {
	const trimmed = value.trim();
	return trimmed && trimmed !== fallback ? trimmed : "";
}

/** Prepare a config for settings.json, leaving built-in prompts empty. */
function configForStorage(config: ModelFixesConfig): ModelFixesConfig {
	return {
		...config,
		stopGuard: {
			...config.stopGuard,
			question: storedPrompt(config.stopGuard.question, DEFAULT_CONFIG.stopGuard.question),
			criteria: {
				true: storedPrompt(config.stopGuard.criteria.true, DEFAULT_CONFIG.stopGuard.criteria.true),
				false: storedPrompt(config.stopGuard.criteria.false, DEFAULT_CONFIG.stopGuard.criteria.false),
			},
			nudge: storedPrompt(config.stopGuard.nudge, DEFAULT_CONFIG.stopGuard.nudge),
			guideline: storedPrompt(config.stopGuard.guideline, DEFAULT_CONFIG.stopGuard.guideline),
		},
		toolGuard: {
			...config.toolGuard,
			question: storedPrompt(config.toolGuard.question, DEFAULT_CONFIG.toolGuard.question),
			criteria: {
				true: storedPrompt(config.toolGuard.criteria.true, DEFAULT_CONFIG.toolGuard.criteria.true),
				false: storedPrompt(config.toolGuard.criteria.false, DEFAULT_CONFIG.toolGuard.criteria.false),
			},
			transcriptQuestion: storedPrompt(
				config.toolGuard.transcriptQuestion,
				DEFAULT_CONFIG.toolGuard.transcriptQuestion,
			),
			transcriptCriteria: {
				true: storedPrompt(
					config.toolGuard.transcriptCriteria.true,
					DEFAULT_CONFIG.toolGuard.transcriptCriteria.true,
				),
				false: storedPrompt(
					config.toolGuard.transcriptCriteria.false,
					DEFAULT_CONFIG.toolGuard.transcriptCriteria.false,
				),
			},
		},
	};
}

/** Write the `modelFixes` block of settings.json and keep every other key. */
export async function saveConfig(config: ModelFixesConfig): Promise<void> {
	const settings = await readSettings();
	settings.modelFixes = configForStorage(config);
	await mkdir(dirname(SETTINGS_PATH), { recursive: true });
	await writeFile(SETTINGS_PATH, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** A discovered classifier that applies to this session only. */
type ClassifierChoice = { provider: string; model: string };

/** Session key used when no session manager id is available. */
export const DEFAULT_SESSION_KEY = "default";

/** Read a stable session key from an extension context. */
export function sessionKey(ctx: { sessionManager?: { getSessionId?: () => string } } | undefined): string {
	try {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 ? id : DEFAULT_SESSION_KEY;
	} catch {
		return DEFAULT_SESSION_KEY;
	}
}

const runtimeOverrides = new Map<string, Partial<Record<"stopGuard" | "toolGuard", ClassifierChoice>>>();

/** Use one discovered classifier for this session without editing settings.json. */
export function setClassifierOverride(
	key: "stopGuard" | "toolGuard",
	provider: string,
	model: string,
	session = DEFAULT_SESSION_KEY,
): void {
	const entry = runtimeOverrides.get(session) ?? {};
	entry[key] = { provider, model };
	runtimeOverrides.set(session, entry);
}

/** Drop one guard's session override. */
export function clearClassifierOverride(
	key: "stopGuard" | "toolGuard",
	session = DEFAULT_SESSION_KEY,
): void {
	const entry = runtimeOverrides.get(session);
	if (!entry) return;
	delete entry[key];
	if (!entry.stopGuard && !entry.toolGuard) runtimeOverrides.delete(session);
}

/** Drop session overrides. With no session, drop every session override. */
export function clearClassifierOverrides(session?: string): void {
	if (session === undefined) runtimeOverrides.clear();
	else runtimeOverrides.delete(session);
}

/** Apply session overrides to a merged config. */
function applyOverrides(config: ModelFixesConfig, session: string): ModelFixesConfig {
	const overrides = runtimeOverrides.get(session);
	const stop = overrides?.stopGuard;
	const tool = overrides?.toolGuard;
	if (!stop && !tool) return config;
	return {
		...config,
		stopGuard: stop ? { ...config.stopGuard, ...stop } : config.stopGuard,
		toolGuard: tool ? { ...config.toolGuard, ...tool } : config.toolGuard,
	};
}
