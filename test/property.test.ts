import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import * as fc from "fast-check";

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

const { MAX_TIMEOUT_MS, clampTimeout } = await import("../extensions/model-fixes/config.ts");

test("clampTimeout keeps integers in the accepted timeout range", () => {
	fc.assert(
		fc.property(fc.integer({ min: 1, max: 2_000_000 }), (value) => {
			const clamped = clampTimeout(value, 1000);
			assert.ok(Number.isInteger(clamped));
			assert.ok(clamped >= 1 && clamped <= MAX_TIMEOUT_MS);
			assert.equal(clamped, Math.min(value, MAX_TIMEOUT_MS));
		}),
	);
});

test("clampTimeout falls back for invalid values", () => {
	for (const value of [Infinity, -Infinity, Number.NaN, 0, -5, 1.5, "100", null, undefined]) {
		assert.equal(clampTimeout(value, 1000), value === 1.5 ? 1 : 1000);
	}
});
