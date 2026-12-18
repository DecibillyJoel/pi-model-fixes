/**
 * Image request guard (whole-request size cap)
 *
 * Pi replays the full conversation on every request and inlines every image as
 * a base64 data URL, so images accumulate across a session until the body
 * crosses a provider's request cap — after which every request fails
 * identically and the session cannot continue (the stored history is
 * "poisoned").
 *
 * This extension runs on the request-time `context` hook. The hook operates on
 * a pi-managed clone, so stored history is never rewritten. When the request's
 * images would exceed the cap it:
 *
 *   1. drops the image blocks from every message older than the newest
 *      image-bearing message, replacing each with a short text placeholder;
 *   2. if the newest message's images still do not fit, downscales them with
 *      pi's resizeImage() to a per-image byte budget (older-than-newest images
 *      are never resized — they are dropped outright).
 *
 * The transform is idempotent and request-local. Set `modelFixes.imageGuard`
 * `enabled` to false in settings.json to disable it.
 */
import { createHash } from "node:crypto";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_IMAGE_RESIZE,
  MIN_IMAGE_BUDGET_BYTES,
  PER_IMAGE_FLOOR_BYTES,
  PROVIDER_MAX_REQUEST_BYTES,
  SAFETY_MARGIN_BYTES,
  loadConfig,
  sessionKey,
} from "./config.js";

/** Resize profile: the shared NanoGPT defaults, overridden by the model's own limits. */
export interface ResizeProfile {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes: number;
  jpegQuality?: number;
}

/**
 * Resolve the resize profile for a model. The model's `inputLimits.images.resize`
 * is the same knob pi-ai reads for its own preprocessing, so honoring it here
 * keeps one policy for both paths.
 */
export function resizeProfileFor(model: unknown, maxBytes: number): ResizeProfile {
  const override = (
    model as { inputLimits?: { images?: { resize?: Partial<ResizeProfile> } } } | undefined
  )?.inputLimits?.images?.resize;
  return { ...DEFAULT_IMAGE_RESIZE, ...override, maxBytes };
}

/** Whole-request byte cap: the model's declared cap wins, else the configured cap. */
export function requestCapFor(model: unknown, fallback: number = PROVIDER_MAX_REQUEST_BYTES): number {
  const declared = (model as { inputLimits?: { maxRequestBytes?: number } } | undefined)
    ?.inputLimits?.maxRequestBytes;
  return typeof declared === "number" ? declared : fallback;
}

export const OMITTED_PLACEHOLDER =
  "[Image omitted: only the most recent image(s) are sent; older images were dropped to keep the request under the provider's size limit.]";
export const UNFIT_PLACEHOLDER =
  "[Image omitted: it could not be resized below the provider's request size limit.]";

export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
  [key: string]: unknown;
}

export function isImageBlock(block: unknown): block is ImageBlock {
  return (
    !!block &&
    typeof block === "object" &&
    (block as { type?: unknown }).type === "image" &&
    typeof (block as { data?: unknown }).data === "string"
  );
}

export function imageBytes(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) if (isImageBlock(block)) total += block.data.length;
  return total;
}

/**
 * UTF-8 byte length of a string. The request is measured in UTF-8 bytes, but
 * `String.length` counts UTF-16 units, so non-ASCII text would be undercounted.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Cache resized results so the same image is not re-encoded on every request. */
export const resizeCache = new Map<string, { data: string; mimeType: string } | null>();

/** Cache key for one image and profile, using a hash of the full base64 data. */
export function resizeCacheKey(block: ImageBlock, profile: ResizeProfile): string {
  const hash = createHash("sha256").update(block.data).digest("hex");
  return `${block.mimeType}:${block.data.length}:${hash}:${profile.maxWidth}x${profile.maxHeight}:${profile.jpegQuality}:${profile.maxBytes}`;
}

export async function shrinkImage(
  block: ImageBlock,
  profile: ResizeProfile,
): Promise<{ data: string; mimeType: string } | null> {
  const key = resizeCacheKey(block, profile);
  if (resizeCache.has(key)) return resizeCache.get(key) ?? null;
  let result: { data: string; mimeType: string } | null = null;
  try {
    const bytes = new Uint8Array(Buffer.from(block.data, "base64"));
    const resized = await resizeImage(bytes, block.mimeType, profile);
    if (resized) result = { data: resized.data, mimeType: resized.mimeType };
  } catch {
    result = null;
  }
  if (resizeCache.size > 64) resizeCache.clear();
  resizeCache.set(key, result);
  return result;
}

export default function imageRequestGuard(pi: ExtensionAPI) {
  pi.on("context", async (event, ctx) => {
    const config = await loadConfig(sessionKey(ctx));
    if (!config.imageGuard.enabled) return;
    const messages = event.messages as unknown[];
    if (!Array.isArray(messages) || messages.length === 0) return;

    // Find the newest image-bearing message and the total image bytes.
    let newestImageIndex = -1;
    let totalImageBytes = 0;
    for (let i = 0; i < messages.length; i++) {
      const bytes = imageBytes((messages[i] as { content?: unknown } | null)?.content);
      if (bytes > 0) {
        newestImageIndex = i;
        totalImageBytes += bytes;
      }
    }
    if (newestImageIndex === -1) return;

    // Non-image bytes: base64 is JSON-safe ASCII, so the stringified UTF-8
    // length minus the raw image data is an exact measure of everything else
    // in the transcript.
    let nonImageBytes = 0;
    try {
      nonImageBytes = utf8ByteLength(JSON.stringify(messages)) - totalImageBytes;
    } catch {
      nonImageBytes = 0;
    }
    const target = Math.max(
      MIN_IMAGE_BUDGET_BYTES,
      requestCapFor(ctx.model, config.imageGuard.maxRequestBytes) -
        SAFETY_MARGIN_BYTES -
        Math.max(0, nonImageBytes),
    );
    if (totalImageBytes <= target) return;

    // 1) Drop images from every message older than the newest image message.
    let changed = false;
    const guarded = messages.map((raw, index) => {
      const message = raw as { content?: unknown };
      if (index >= newestImageIndex || !Array.isArray(message?.content)) return raw;
      if (!message.content.some(isImageBlock)) return raw;
      changed = true;
      const content = (message.content as unknown[]).map((block) =>
        isImageBlock(block) ? { type: "text", text: OMITTED_PLACEHOLDER } : block,
      );
      return { ...(raw as object), content };
    });

    // 2) Shrink the newest message's images if they still exceed the budget.
    const newest = guarded[newestImageIndex] as { content?: unknown };
    const newestImages = Array.isArray(newest?.content)
      ? (newest.content as unknown[]).filter(isImageBlock)
      : [];
    const newestBytes = newestImages.reduce((sum, block) => sum + block.data.length, 0);
    if (newestBytes > target) {
      const perImageBudget = Math.max(
        PER_IMAGE_FLOOR_BYTES,
        Math.floor(target / newestImages.length),
      );
      const replacements = new Map<ImageBlock, unknown>();
      for (const block of newestImages) {
        if (block.data.length <= perImageBudget) continue;
        const shrunk = await shrinkImage(block, resizeProfileFor(ctx.model, perImageBudget));
        replacements.set(
          block,
          shrunk
            ? { ...block, data: shrunk.data, mimeType: shrunk.mimeType }
            : { type: "text", text: UNFIT_PLACEHOLDER },
        );
      }
      if (replacements.size > 0) {
        changed = true;
        const content = (newest.content as unknown[]).map(
          (block) => replacements.get(block as ImageBlock) ?? block,
        );
        guarded[newestImageIndex] = { ...(newest as object), content };
      }
    }

    if (!changed) return;
    return { messages: guarded as typeof event.messages };
  });
}
