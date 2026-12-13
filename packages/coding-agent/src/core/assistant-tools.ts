/**
 * Load only the local tool extensions the owner named for the assistant. Use
 * the coding mode's actual module loader, contexts, handlers and tool wrappers,
 * without project discovery, coding tools or a second command interpreter.
 */
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AssistantSessionOptions } from "./assistant-session.ts";
import { ExtensionRunner, loadExtensions, wrapRegisteredTool } from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { ModelRegistry } from "./model-registry.ts";

export interface AssistantToolModules {
	paths: string[];
	/** The owner knows the limits and reserved names of the client tool catalog. */
	select(tools: readonly { path: string; tool: AgentTool }[]): AgentTool[];
	failed(path: string): void;
}

function unavailable(): never {
	throw new Error("This action is not available to assistant tool extensions");
}

/** The runner is replaced on Reload. Stream and tool hooks consult current for each call. */
export class AssistantTools {
	current?: ExtensionRunner;

	async close(reason: "reload" | "quit"): Promise<void> {
		const runner = this.current;
		if (!runner) return;
		this.current = undefined;
		try {
			await emitSessionShutdownEvent(runner, { type: "session_shutdown", reason });
		} finally {
			runner.invalidate();
		}
	}

	async open(
		modules: AssistantToolModules,
		options: AssistantSessionOptions,
		agent: Agent,
		install: (tools: AgentTool[]) => void,
		reason: "startup" | "reload",
	): Promise<void> {
		const { sessionManager, modelRuntime, settingsManager } = options;
		const cwd = sessionManager.getCwd();
		const { extensions, runtime, errors } = await loadExtensions(modules.paths, cwd);
		for (const { path } of errors) modules.failed(path);
		const runner = new ExtensionRunner(extensions, runtime, cwd, sessionManager, new ModelRegistry(modelRuntime));
		this.current = runner;
		runner.onError(({ extensionPath }) => modules.failed(extensionPath));

		// Only remember explicit choices for tools already registered. A later model_select
		// can add a new tool or withdraw a formerly visible one.
		const selected = new Map<string, boolean>();
		const refreshTools = () => {
			const registered = runner.getAllRegisteredTools().filter(({ definition }) => {
				const exposure = definition.exposure ?? "direct";
				return (
					(exposure === "direct" || exposure === "model-only") &&
					(selected.get(definition.name) ?? definition.defaultActive !== false)
				);
			});
			const tools = registered.map((entry) => ({
				path: entry.sourceInfo.path,
				tool: wrapRegisteredTool(entry, runner),
			}));
			install(modules.select(tools));
		};

		runner.bindCore(
			{
				// These are tool extensions, not a way to send messages as the owner or change the assistant's identity.
				sendMessage: unavailable,
				sendUserMessage: unavailable,
				appendEntry: unavailable,
				appendUsage: unavailable,
				setSessionName: unavailable,
				setLabel: unavailable,
				setModel: unavailable,
				setThinkingLevel: unavailable,
				getSessionName: () => sessionManager.getSessionName(),
				getSettings: () => settingsManager.getSettings(),
				getActiveTools: () => agent.state.tools.map((t) => t.name),
				getAllTools: () =>
					runner.getAllRegisteredTools().map(({ definition, sourceInfo }) => ({
						name: definition.name,
						description: definition.description,
						parameters: definition.parameters,
						exposure: definition.exposure ?? "direct",
						sourceInfo,
						annotations: definition.annotations,
						namespace: definition.namespace,
					})),
				setActiveTools: (names) => {
					const enabled = new Set(names);
					for (const { definition } of runner.getAllRegisteredTools()) {
						if (definition.exposure !== "hidden") selected.set(definition.name, enabled.has(definition.name));
					}
					refreshTools();
				},
				refreshTools,
				getCommands: () => [],
				getThinkingLevel: () => options.selection().thinkingLevel,
			},
			{
				getModel: () => options.selection().model,
				getScopedModels: () => [],
				isIdle: () => !agent.state.isStreaming,
				isProjectTrusted: () => false,
				getSignal: () => agent.signal,
				abort: () => agent.abort(),
				hasPendingMessages: () => agent.hasQueuedMessages(),
				shutdown: unavailable,
				getContextUsage: () => undefined,
				compact: unavailable,
				getSystemPrompt: () => agent.state.systemPrompt,
			},
			{
				registerProvider: unavailable,
				registerNativeProvider: unavailable,
				unregisterProvider: unavailable,
				registerVirtualModel: unavailable,
				unregisterVirtualModel: unavailable,
			},
		);
		refreshTools();
		await runner.emit({ type: "session_start", reason });
	}

	async modelSelected(model: Model<Api>, previousModel?: Model<Api>): Promise<void> {
		if (previousModel?.provider === model.provider && previousModel.id === model.id) return;
		await this.current?.emit({ type: "model_select", model, previousModel, source: "set" });
	}
}
