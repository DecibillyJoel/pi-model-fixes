/**
 * Settings and limits for the model-fix guards. This is the leaf module: it
 * imports no other module here.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_CONTINUATIONS, clampContinuationLimit } from "./stop-gate.js";

export const AGENT_DIR = join(homedir(), ".pi", "agent");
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

/** Provider and model the stop guard asks. */
export interface StopGuardConfig {
	enabled: boolean;
	provider: string;
	model: string;
	maxContinuations: number;
}

/** Limits of the image request guard. */
export interface ImageGuardConfig {
	enabled: boolean;
	maxRequestBytes: number;
}

export interface ModelFixesConfig {
	stopGuard: StopGuardConfig;
	imageGuard: ImageGuardConfig;
}

export const DEFAULT_CONFIG: ModelFixesConfig = {
	stopGuard: {
		enabled: true,
		provider: "openrouter",
		model: "~typesafe/jev-latest",
		maxContinuations: DEFAULT_MAX_CONTINUATIONS,
	},
	imageGuard: {
		enabled: true,
		maxRequestBytes: PROVIDER_MAX_REQUEST_BYTES,
	},
};

/** A whole number above zero, else the fallback. */
function positive(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

/** A non-empty string, else the fallback. */
function text(value: unknown, fallback: string): string {
	return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** A boolean, else the fallback. */
function flag(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/** Read the `modelFixes` block of settings.json, merged over the defaults. */
export async function loadConfig(): Promise<ModelFixesConfig> {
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
	return {
		stopGuard: {
			enabled: flag(stop?.enabled, DEFAULT_CONFIG.stopGuard.enabled),
			provider: text(stop?.provider, DEFAULT_CONFIG.stopGuard.provider),
			model: text(stop?.model, DEFAULT_CONFIG.stopGuard.model),
			maxContinuations: clampContinuationLimit(
				stop?.maxContinuations ?? DEFAULT_CONFIG.stopGuard.maxContinuations,
			),
		},
		imageGuard: {
			enabled: flag(image?.enabled, DEFAULT_CONFIG.imageGuard.enabled),
			maxRequestBytes: positive(image?.maxRequestBytes, DEFAULT_CONFIG.imageGuard.maxRequestBytes),
		},
	};
}
