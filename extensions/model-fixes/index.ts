/**
 * Model fixes that any provider needs: cap the size of an image request,
 * continue a run that stops on plain text while the task is unfinished, and
 * repair a replayed reasoning-model tool-call turn with no reasoning item.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import imageRequestGuard from "./image-guard.js";
import reasoningReplayFix from "./reasoning-replay-fix.js";
import registerStopGuard from "./stop-guard.js";
import registerToolGuard from "./tool-guard.js";

export default function (pi: ExtensionAPI) {
	imageRequestGuard(pi);
	registerStopGuard(pi);
	registerToolGuard(pi);
	reasoningReplayFix(pi);
}
