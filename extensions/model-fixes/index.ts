/**
 * Model fixes that any provider needs: cap the size of an image request,
 * continue a run that stops on plain text while the task is unfinished, and
 * repair a replayed reasoning-model tool-call turn with no reasoning item.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import imageRequestGuard from "./image-guard.js";
import registerClassifierDiscovery from "./classifier-discovery.js";
import reasoningReplayFix from "./reasoning-replay-fix.js";
import registerStopGuard from "./stop-guard.js";
import registerToolGuard from "./tool-guard.js";
import { runModelFixesCommand } from "./ui.js";

export default function (pi: ExtensionAPI) {
	imageRequestGuard(pi);
	registerClassifierDiscovery(pi);
	registerStopGuard(pi);
	registerToolGuard(pi);
	reasoningReplayFix(pi);
	pi.registerCommand("model-fixes", {
		description: "Configure the stop guard, tool guard, and image guard: switches, models, limits, and prompts",
		handler: async (_args, ctx) => {
			try {
				await runModelFixesCommand(ctx);
			} catch (error) {
				ctx.ui.notify(
					`Model fixes error: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}
