import type { Api, Model, ToolCall } from "./types.ts";

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";

export function resolveCodexUrl(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_CODEX_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

/** Codex's tool-search namespace doesn't change tool names. A clock is a distinct local tool. */
export function toolCallLabel(call: Pick<ToolCall, "name" | "namespace">): string {
	return call.namespace === "clock" ? `clock.${call.name}` : call.name;
}

/**
 * Extra inputs verified on the direct Codex subscription, not implied by the model
 * name or the use of the Responses API. Subscription sharing rejects agent_message.
 */
export function getCodexCapabilities(
	model: Pick<Model<Api>, "provider" | "api" | "id" | "baseUrl" | "extensionStream"> | undefined,
): { persistent?: { overridesThinking: boolean }; agentMessage?: boolean } | undefined {
	if (model?.provider !== "openai-codex" || model.api !== "openai-codex-responses" || model.extensionStream)
		return undefined;
	if (model.id !== "gpt-6.3-astra" || resolveCodexUrl(model.baseUrl) !== resolveCodexUrl()) return undefined;
	return { persistent: { overridesThinking: true }, agentMessage: true };
}
