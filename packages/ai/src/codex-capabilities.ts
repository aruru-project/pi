/**
 * Extra inputs verified on the direct Codex subscription, not implied by the model
 * name or the use of the Responses API. Subscription sharing rejects agent_message.
 */
export function getCodexCapabilities(
	model: { provider: string; api: string; id: string } | undefined,
): { persistent?: { overridesThinking: boolean }; agentMessage?: boolean } | undefined {
	if (model?.provider !== "openai-codex" || model.api !== "openai-codex-responses") return undefined;
	if (model.id === "gpt-6.3-astra") return { persistent: { overridesThinking: true }, agentMessage: true };
	return undefined;
}
