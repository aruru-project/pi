/** The two modes use the same extension interception and image limits, including after reload. */
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	Agent,
	BeforeToolCallContext,
	BeforeToolCallResult,
} from "@earendil-works/pi-agent-core";
import { type Api, type Model, toolCallLabel } from "@earendil-works/pi-ai";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import type { ExtensionRunner } from "./extensions/index.ts";
import type { SettingsManager } from "./settings-manager.ts";

export class SessionToolHooks {
	private readonly runner: () => ExtensionRunner | undefined;
	private readonly model: () => Model<Api> | undefined;
	private readonly settingsManager: SettingsManager;
	private readonly mode: "coding" | "assistant";

	constructor(
		mode: "coding" | "assistant",
		agent: Agent,
		settings: SettingsManager,
		runner: () => ExtensionRunner | undefined,
		model: () => Model<Api> | undefined,
	) {
		this.mode = mode;
		this.settingsManager = settings;
		this.runner = runner;
		this.model = model;
		agent.beforeToolCall = (context) => this.before(context);
		agent.afterToolCall = (context) => this.after(context);
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	async before(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this.runner();
		if (!runner?.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCallLabel(toolCall),
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			// A resident tool failure is visible in persistent chat. It may carry private extension configuration.
			if (this.mode === "assistant") throw new Error("助手扩展未完成调用前检查，本次没有执行工具。");
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	async after(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this.runner();
		const hookResult = runner?.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCallLabel(toolCall),
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this.model()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}
}
