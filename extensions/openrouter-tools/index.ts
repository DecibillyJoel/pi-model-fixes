/**
 * OpenRouter tool: let the agent call any OpenRouter REST route directly with
 * the credential that the harness already stores.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BASE_URL, PROVIDER, REQUEST_TIMEOUT_MS } from "./config.js";
import { requestJson } from "./http.js";

const DESCRIPTION =
	"Call an OpenRouter REST route with the stored API key. " +
	`Paths are relative to ${BASE_URL}, for example "models", "credits", or "chat/completions". ` +
	"For example: list the text models with path \"models\". Read the remaining credit with path \"credits\".";

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "openrouter_request",
		label: "OpenRouter Request",
		description: DESCRIPTION,
		parameters: Type.Object({
			method: Type.Union([Type.Literal("GET"), Type.Literal("POST")], {
				description: "HTTP method. Use GET for reads and POST for writes.",
			}),
			path: Type.String({
				description: "Route relative to the OpenRouter base URL. A leading slash is optional.",
			}),
			body: Type.Optional(Type.Unknown({ description: "JSON body for a POST request." })),
		}),
		annotations: { openWorldHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const key = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
			const result = await requestJson(params.method, params.path, {
				baseUrl: BASE_URL,
				timeoutMs: REQUEST_TIMEOUT_MS,
				body: params.body,
				signal,
				key,
			});
			const body =
				result === undefined ? "" : typeof result === "string" ? result : JSON.stringify(result, null, 2);
			const text = body.trim() ? body : "(empty response body)";
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	});
}
