/**
 * Model fixes that any provider needs: cap the size of an image request, and
 * continue a run that stops on plain text while the task is unfinished.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import imageRequestGuard from "./image-guard.js";
import registerStopGuard from "./stop-guard.js";

export default function (pi: ExtensionAPI) {
	imageRequestGuard(pi);
	registerStopGuard(pi);
}
