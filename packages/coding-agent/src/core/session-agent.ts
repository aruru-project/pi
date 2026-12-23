/**
 * The two Dock modes run the same agent loop against one session, credential
 * owner and transport. Project discovery and warming belong only to coding.
 */
import {
	Agent,
	type AgentInitialState,
	type AgentMessage,
	type AgentOptions,
	type StreamFn,
} from "@earendil-works/pi-agent-core";
import {
	type Api,
	type ClientIdentity,
	lazyStream,
	type Model,
	type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { CacheWarmer } from "./cache-warmer.ts";
import { getClientIdentity } from "./client-identity.ts";
import type { ExtensionRunner } from "./extensions/index.ts";
import { convertToLlm } from "./messages.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import type { SessionManager } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";

/**
 * The runtime that owns a stream decides its transport and resolves auth itself.
 * Passing pre-resolved credentials would replace the stored OAuth login (#11520).
 */
export const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/** Scoped to the exact request prepared for one inference, never a summary or a later selection. */
export const requestRouteChecks = new WeakMap<
	Model<Api>,
	{
		checkRoute(model: Model<Api>): void;
		checkPayload(): void;
	}
>();

export interface SessionServices {
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	modelRuntime: ModelRuntime;
	/** Decorate the request at its source, including summaries. Replacing streamFunction loses the SDK's auth ownership. */
	wrapPayload?: (hook: AgentOptions["onPayload"]) => AgentOptions["onPayload"];
}

type SessionAgentOptions = SessionServices & {
	initialState: AgentInitialState;
	extensionRunnerRef: { current?: ExtensionRunner };
} & (
		| {
				mode: "coding";
				cacheWarmer: CacheWarmer;
				convertToLlm: NonNullable<AgentOptions["convertToLlm"]>;
		  }
		| {
				mode: "assistant";
				identity: ClientIdentity;
				prepareRequest: NonNullable<AgentOptions["prepareRequest"]>;
		  }
	);

export function createSessionAgent(options: SessionAgentOptions): Agent {
	const { sessionManager, settingsManager, modelRuntime, extensionRunnerRef, wrapPayload } = options;
	const coding = options.mode === "coding" ? options : undefined;
	const identity = options.mode === "assistant" ? options.identity : getClientIdentity();
	const buildRequestOptions = (options: ModelsSimpleStreamOptions = {}): ModelsSimpleStreamOptions => {
		const providerRetrySettings = settingsManager.getProviderRetrySettings();
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
		const headerRunner = extensionRunnerRef.current;
		return {
			...options,
			onPayload: wrapPayload ? wrapPayload(options.onPayload) : options.onPayload,
			timeoutMs: options.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs,
			websocketConnectTimeoutMs: options.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs(),
			maxRetries: options.maxRetries ?? providerRetrySettings.maxRetries,
			maxRetryDelayMs: options.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
			// Replaces the agent loop's default identity.
			identity,
			transformHeaders: async (headers) =>
				headerRunner?.hasHandlers("before_provider_headers")
					? headerRunner.emitBeforeProviderHeaders(headers)
					: headers,
		};
	};
	// Warm only requests for the selected model. Requests a virtual selection routed, or that an
	// extension redirected, may not be repeated by the next request, so warming them could be wasted.
	const cacheContextIsCurrent = (requestModel: Model<Api>) => {
		const messages = agent.state.messages;
		return () => {
			const currentModel = agent.state.model;
			const currentMessages = agent.state.messages;
			return (
				currentModel.provider === requestModel.provider &&
				currentModel.id === requestModel.id &&
				messages.length <= currentMessages.length &&
				messages.every((message, index) => currentMessages[index] === message)
			);
		};
	};
	const transformProviderPayload = async (payload: unknown) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("before_provider_request")) return payload;
		return runner.emitBeforeProviderRequest(payload);
	};
	const handleProviderResponse: NonNullable<ModelsSimpleStreamOptions["onResponse"]> = async (response) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("after_provider_response")) return;
		await runner.emit({
			type: "after_provider_response",
			status: response.status,
			headers: response.headers,
		});
	};
	const handleProviderStreamEvent: NonNullable<ModelsSimpleStreamOptions["onProviderStreamEvent"]> = async (
		data,
		model,
	) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("provider_stream_event")) return;
		await runner.emit({
			data,
			type: "provider_stream_event",
			provider: model.provider,
			api: model.api,
			model: model.id,
		});
	};

	const agent = new Agent({
		initialState: options.initialState,
		identity,
		convertToLlm: coding?.convertToLlm ?? convertToLlm,
		prepareRequest: options.mode === "assistant" ? options.prepareRequest : undefined,
		streamFn: async (model, context, options) => {
			const requestOptions = buildRequestOptions(options);
			// Compaction and summaries use their own routing ids; only session requests
			// replace the cache entry, so warming restarts from them. Keep warming while
			// the current transcript still extends the request's prefix. Agent state may
			// shallow-copy the messages array or refresh the model object without changing
			// the provider request, so top-level object identity is not a valid cache key.
			if (coding && options?.sessionId === sessionManager.getSessionId()) {
				// A per-inference payload hook (e.g. Persistent time observations) is not
				// replayable. In particular, do not make model calls while the session sleeps.
				if (options.onPayload !== agent.onPayload) coding.cacheWarmer.cancel();
				else coding.cacheWarmer.start({ model, context, options: requestOptions }, cacheContextIsCurrent(model));
			}
			// A context hook can replace the provider after prepareRequest. Check
			// before dispatch, and don't accept a tool call or a successful result
			// from a custom transport that bypassed the per-request payload hook.
			const checks = requestRouteChecks.get(model);
			if (!checks) return modelRuntime.streamSimple(model, context, requestOptions);
			const route = modelRuntime.streamModel(model);
			checks.checkRoute(route);
			const stream = modelRuntime.streamSimple(model, context, requestOptions);
			if (!route.extensionStream) return stream;
			const { checkPayload } = checks;
			async function* checked() {
				for await (const event of stream) {
					if (event.type === "done") checkPayload();
					yield event;
				}
			}
			return lazyStream(model, async () => checked(), undefined, options?.signal);
		},
		onPayload: transformProviderPayload,
		onResponse: handleProviderResponse,
		onProviderStreamEvent: handleProviderStreamEvent,
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
		steeringMode: coding ? settingsManager.getSteeringMode() : "all",
		followUpMode: coding ? settingsManager.getFollowUpMode() : "all",
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});

	if (!coding) {
		// A model switch may replace a tool while a reply is still in flight.
		agent.prepareNextTurnWithContext = ({ context }) => ({ context: { ...context, tools: agent.state.tools } });
	}
	runtimeStreamFunctions.set(agent.streamFunction, modelRuntime);
	return agent;
}

/** Summaries and shell output have their own entries. Both modes keep ordinary tool and message history alike. */
export function appendSessionMessage(session: SessionManager, message: AgentMessage): string | undefined {
	switch (message.role) {
		case "custom":
			return session.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
		case "system":
		case "user":
		case "assistant":
		case "toolResult":
			return session.appendMessage(message);
		default:
			return undefined;
	}
}
