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

export type CodexRoute = Pick<Model<Api>, "provider" | "api" | "id" | "baseUrl" | "extensionStream">;

/** Built-in transports using the Responses serializer. Extensions can supply their own adapter. */
export function canRouteCodexInputs(model: Pick<CodexRoute, "api" | "extensionStream">): boolean {
	return (
		model.api === "openai-codex-responses" ||
		model.api === "openai-responses" ||
		model.api === "azure-openai-responses" ||
		model.extensionStream === true
	);
}

/** Route selection belongs to the caller. Only the wire semantics are engine policy. */
export function getCodexCapabilities(
	model: Pick<Model<Api>, "api" | "extensionStream" | "codexInputs"> | undefined,
): { persistent?: { overridesThinking: boolean }; agentMessage?: boolean } | undefined {
	if (!model?.codexInputs || !canRouteCodexInputs(model)) return undefined;
	const { persistent, agentMessage } = model.codexInputs;
	if (!persistent && !agentMessage) return undefined;
	return { ...(persistent ? { persistent: { overridesThinking: true } } : {}), agentMessage };
}
