import assert from "node:assert/strict";
import { registerHooks } from "node:module";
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

const imageGuard = await import("../extensions/model-fixes/image-guard.ts");

test("two different same-size images with the same prefix get different cache keys", () => {
	const prefix = "A".repeat(64);
	const profile = { maxWidth: 100, maxHeight: 100, maxBytes: 1000, jpegQuality: 80 };
	const first = { type: "image" as const, mimeType: "image/png", data: `${prefix}${"A".repeat(120)}` };
	const second = { type: "image" as const, mimeType: "image/png", data: `${prefix}${"B".repeat(120)}` };
	assert.equal(first.data.length, second.data.length);
	assert.equal(first.data.slice(0, 64), second.data.slice(0, 64));
	assert.notEqual(imageGuard.resizeCacheKey(first, profile), imageGuard.resizeCacheKey(second, profile));
});
