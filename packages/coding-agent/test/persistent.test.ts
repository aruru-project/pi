// Use the real session, loop and Codex transport. Only the WebSocket peer is scripted.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCodexCapabilities, type Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	type AgentSession,
	AssistantSession,
	createAgentSession,
	DefaultResourceLoader,
	getPersistentCapability,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "../src/index.ts";

const model: Model<"openai-codex-responses"> = {
	id: "gpt-6.3-astra",
	provider: "openai-codex",
	api: "openai-codex-responses",
	name: "Astra",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 1 },
	contextWindow: 200000,
	maxTokens: 4096,
	promptCache: { short: 300 },
	compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true, supportsMidConvoEffort: true },
};
interface Request {
	input: {
		role?: string;
		type?: string;
		output?: string;
		content?: string | { text: string }[];
		reasoning?: { effort: string };
		namespace?: string;
	}[];
	tools?: { type: string; name: string; tools: { name: string }[] }[];
	reasoning: { effort: string };
	previous_response_id?: string;
}

function text(request: Request): string {
	return request.input
		.flatMap(({ content }) => (typeof content === "string" ? [content] : (content?.map((item) => item.text) ?? [])))
		.join("\n");
}

const requests: Request[] = [];
const aboveThreshold = { input_tokens: 183600, output_tokens: 17, total_tokens: 183617 };
type Reply = "done" | "curr_time" | "sleep" | "short" | "ordinarySleep" | "error" | "overloaded";
const replies: (Reply | { reply: Reply; usage: typeof aboveThreshold })[] = [];
let dir: string;
let runtime: ModelRuntime;
let settings: SettingsManager;
const sessions: (AgentSession | AssistantSession)[] = [];

class Socket extends EventTarget {
	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}

	send(body: string): void {
		const n = requests.push(JSON.parse(body));
		const scripted = replies.shift() ?? "done";
		const { reply, usage } = typeof scripted === "string" ? { reply: scripted, usage: undefined } : scripted;
		const item =
			reply === "done"
				? {
						type: "message",
						role: "assistant",
						id: `msg_${n}`,
						content: [{ type: "output_text", text: "Finished" }],
					}
				: {
						type: "function_call",
						namespace: reply === "ordinarySleep" ? undefined : "clock",
						name: reply === "short" || reply === "ordinarySleep" ? "sleep" : reply,
						id: `fc_${n}`,
						call_id: `call_${n}`,
						arguments:
							reply === "sleep" ? '{"duration_ms":43200000}' : reply === "short" ? '{"duration_ms":1}' : "{}",
					};
		const send = (event: object) => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
		queueMicrotask(() => {
			if (reply === "error" || reply === "overloaded") {
				send({
					type: "response.failed",
					response: {
						status: "failed",
						error:
							reply === "error"
								? { code: "invalid_request_error", message: "invalid request" }
								: { code: "server_error", message: "overloaded" },
					},
				});
				return;
			}
			send({ type: "response.output_item.added", item, output_index: 0 });
			send({ type: "response.output_item.done", item, output_index: 0 });
			send({ type: "response.completed", response: { id: `resp_${n}`, status: "completed", usage } });
		});
	}

	close(): void {}
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "pi-persistent-"));
	vi.stubGlobal("WebSocket", Socket);
	vi.stubGlobal("fetch", () => {
		throw new Error("Unexpected HTTP");
	});
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "local" } }),
	).toString("base64");
	runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"openai-codex": {
				type: "oauth",
				access: `test.${payload}.test`,
				expires: Number.MAX_SAFE_INTEGER,
				refresh: "unused",
			},
		}),
		modelsPath: null,
		allowModelNetwork: false,
		resolveCodexInputs: (route) => {
			if (route.provider === "new-channel" && route.id === "future-model") {
				return { persistent: true, agentMessage: false };
			}
			if (
				route.provider === model.provider &&
				route.id === model.id &&
				route.baseUrl === model.baseUrl &&
				!route.extensionStream
			) {
				return { persistent: true, agentMessage: true };
			}
			return undefined;
		},
	});
	settings = SettingsManager.inMemory({ cacheWarming: "idle", retry: { enabled: false } });
});

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	requests.length = replies.length = 0;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	rmSync(dir, { recursive: true, force: true });
});

const extension = vi.fn(async () => ({
	content: [{ type: "text" as const, text: "ordinary extension" }],
	details: {},
}));
async function coding(sessionManager = SessionManager.inMemory(dir), tools: string[] = []) {
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		sessionManager,
		settingsManager: settings,
		model,
		thinkingLevel: "high",
		tools,
		customTools: [
			{
				name: "sleep",
				label: "other",
				description: "An unrelated tool",
				parameters: Type.Object({}),
				execute: extension,
			},
		],
	});
	sessions.push(session);
	return session;
}

it("starts with its own clock even in an empty loadout, wakes on steering and continues over the cached socket", async () => {
	// Copied context may have declared other tools. A restricted child must get only its own clock.
	const copied = SessionManager.inMemory(dir);
	copied.appendMessage({
		role: "system",
		content: "Copied",
		timestamp: Date.now(),
		toolsAdded: [
			{ name: "sleep", description: "Parent extension", parameters: Type.Object({}) },
			{ name: "bash", description: "Parent shell", parameters: Type.Object({}) },
		],
	});
	const session = await coding(copied);
	vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T08:00:00Z"));
	session.persistent.set(true);
	replies.push("curr_time", "sleep", "done");
	const notices: string[] = [];
	const tools: string[] = [];
	session.subscribe((event) => {
		if (event.type === "tool_execution_start") tools.push(event.toolName);
	});
	session.persistent.onChange = () => notices.push(session.persistent.status?.waitingUntil ?? "awake");
	const run = session.prompt("Watch this job");
	await vi.waitFor(() => expect(notices.at(-1)).toBe("2026-10-01T20:00:00.000Z"));
	expect(session.persistent.status?.deadline).toBe("2026-10-02T08:00:00.000Z");
	expect(session.cacheWarmingStatus?.state).toBe("inactive");
	expect(requests[0].reasoning).toEqual({ effort: "disabled" });
	expect(requests[0].tools?.map((t) => [t.type, t.name, t.tools.map((tool) => tool.name)])).toEqual([
		["namespace", "clock", ["curr_time", "sleep"]],
	]);
	expect(requests[0].input.some((item) => item.type === "additional_tools")).toBe(false);
	expect(text(requests[0])).toContain("<persistent_mode>");
	expect(requests[1].previous_response_id).toBe("resp_1");
	expect(requests[1].input[0].output).toContain("2026-10-01 08:00:00 UTC");
	vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-01T08:01:00Z"));
	await session.steer("Change direction");
	await run;
	expect(tools).toEqual(["clock.curr_time", "clock.sleep"]);
	expect(requests[2].previous_response_id).toBe("resp_2");
	expect(requests[2].input[0].output).toContain("interrupted");
	expect(text(requests[2])).toContain("Change direction");
	expect(text(requests[2])).toContain("2026-10-01 08:01:00 UTC");
	expect(session.getLastAssistantText()).toBe("Finished");
	expect(session.persistent.status).toEqual({ enabled: true, overridesThinking: true });
	expect(extension).not.toHaveBeenCalled();
});

it("keeps ordinary effort history and a separately authorized extension distinct from clock.sleep", async () => {
	const session = await coding(undefined, ["sleep"]);
	await session.prompt("First");
	session.setThinkingLevel("low");
	await session.prompt("Second");
	session.persistent.set(true);
	session.persistent.hasPendingInput = () => true;
	replies.push("sleep");
	await session.prompt("Wait for input");
	expect(requests[2].reasoning.effort).toBe("disabled");
	expect(requests[2].input.some((item) => item.type === "configuration_update")).toBe(false);
	expect(requests[3].input[0].output).toContain("interrupted");
	session.persistent.set(false);
	await session.prompt("Ordinary request");
	expect(requests[4].input.some((item) => item.reasoning?.effort === "low")).toBe(true);
	expect(requests[4].input.some((item) => item.namespace === "clock")).toBe(true);
	expect(requests[4].tools?.some((tool) => tool.name === "clock")).toBeFalsy();
	expect(text(requests[4])).not.toContain("<persistent_mode>");
	expect(session.thinkingLevel).toBe("low");
	expect(session.getActiveToolNames()).toEqual(["sleep"]);
	expect(extension).not.toHaveBeenCalled();
});

it("restores the switch before any prompt, not in a copied conversation or after leaving the supported model", async () => {
	runtime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, models: [model] });
	const session = await coding(SessionManager.create(dir, dir));
	session.setThinkingLevel("low");
	session.persistent.set(true);
	const file = session.sessionFile!;
	const { session: restored } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		settingsManager: settings,
		sessionManager: SessionManager.open(file, dir),
	});
	sessions.push(restored);
	expect(restored.thinkingLevel).toBe("low");
	expect(restored.persistent.status?.enabled).toBe(true);
	// Pi import preserves the header ID: a second file is still a separate Work.
	const copy = join(dir, "copy.jsonl");
	copyFileSync(file, copy);
	const imported = await coding(SessionManager.open(copy, dir));
	expect(imported.sessionId).toBe(session.sessionId);
	expect(imported.persistent.status?.enabled).toBe(false);
	const fork = await coding(SessionManager.forkFrom(file, dir, dir));
	expect(fork.persistent.status?.enabled).toBe(false);
	await restored.reload();
	expect(restored.persistent.status?.enabled).toBe(true);
	await restored.setModel({ ...model, id: "gpt-6.2-astra" });
	expect(restored.persistent.status).toBeUndefined();
	expect(() => restored.persistent.set(true)).toThrow();
	await restored.setModel(model);
	expect(restored.persistent.status?.enabled).toBe(false);
	expect((await coding(SessionManager.open(file, dir))).persistent.status?.enabled).toBe(false);
	expect(getPersistentCapability({ ...model, provider: "another" })).toBeUndefined();
});

async function relaySession(skipPayload = false) {
	const transport = runtime.getProvider(model.provider)!;
	const relay = { ...model, id: "future-model", provider: "new-channel", baseUrl: "https://relay.invalid" };
	runtime.registerProvider(relay.provider, {
		api: relay.api,
		apiKey: (await runtime.getAuth(model))!.auth.apiKey,
		baseUrl: relay.baseUrl,
		models: [relay],
		streamSimple: (selected, context, options) =>
			transport.streamSimple(selected, context, skipPayload ? { ...options, onPayload: undefined } : options),
	});
	const session = await coding();
	await session.setModel(runtime.getModel(relay.provider, relay.id)!);
	session.persistent.set(true);
	return session;
}

it("an explicitly configured extension channel can run a new model with clock but text mail", async () => {
	const session = await relaySession();
	replies.push("curr_time");
	await session.sendCustomMessage(
		{
			customType: "dock-work-message",
			display: true,
			content: "Relay mail",
			details: { from: { id: "peer", relation: "peer" }, recipient: "owner" },
		},
		{ triggerTurn: true },
	);
	expect(text(requests[0])).toContain("Relay mail");
	expect(requests[0].input.some((item) => item.type === "agent_message")).toBe(false);
	expect(requests[0].reasoning).toEqual({ effort: "disabled" });
	expect(requests[1].input[0].output).toContain("UTC");
	expect(session.getLastAssistantText()).toBe("Finished");
});

it("a configured extension that bypasses the request hook cannot silently run in ordinary mode", async () => {
	const session = await relaySession(true);
	await session.prompt("Watch this");
	expect(session.persistent.status?.enabled).toBe(false);
	expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
});

it("a custom stream taking over the Codex API keeps ordinary replies but loses private Codex inputs", async () => {
	// This takeover keeps the direct endpoint and catalog and ignores onPayload. Previously
	// the Work showed Persistent as on while the relay actually sent ordinary requests.
	runtime.registerProvider(model.provider, { models: [model] });
	const direct = runtime.getProvider(model.provider)!;
	const session = await coding();
	session.persistent.set(true);
	// Context hooks run between model selection and dispatch, so even a prepared
	// request can land on a new transport.
	const transform = session.agent.transformContext;
	session.agent.transformContext = async (messages, signal) => {
		runtime.registerProvider(model.provider, {
			api: model.api,
			streamSimple: (selected, context, options) =>
				direct.streamSimple(selected, context, { ...options, onPayload: undefined }),
		});
		return transform?.(messages, signal) ?? messages;
	};
	await session.prompt("A selection made before the takeover");
	expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
	await runtime.refresh({ allowNetwork: false });
	expect(getCodexCapabilities(runtime.getModel(model.provider, model.id))).toBeUndefined();
	expect(getPersistentCapability(session.model)).toBeUndefined();
	expect(session.persistent.status).toBeUndefined();
	expect(() => session.persistent.set(true)).toThrow();
	const ordinary = await coding();
	await ordinary.sendCustomMessage(
		{
			customType: "dock-work-message",
			display: true,
			content: "Relay mail",
			details: { from: { id: "peer", relation: "peer" }, recipient: "owner" },
		},
		{ triggerTurn: true },
	);
	expect(ordinary.getLastAssistantText()).toBe("Finished");
	expect(text(requests[0])).toContain("Relay mail");
	expect(requests[0].input.some((item) => item.type === "agent_message")).toBe(false);
	runtime.unregisterProvider(model.provider);
	runtime.registerProvider(model.provider, { models: [model], headers: { "x-normal": "header" } });
	expect(getPersistentCapability(runtime.getModel(model.provider, model.id))).toEqual({ overridesThinking: true });
	expect(session.persistent.status?.enabled).toBe(false);
	runtime.registerNativeProvider({
		...direct,
		streamSimple: (selected, context, options) => direct.streamSimple(selected, context, options),
	});
	expect(getCodexCapabilities(runtime.getModel(model.provider, model.id))).toBeUndefined();
});

it("a speed hook preserves Persistent, but a request reroute closes the switch and reports the failure", async () => {
	let reroute = false;
	const loader = new DefaultResourceLoader({
		cwd: dir,
		agentDir: dir,
		settingsManager: settings,
		extensionFactories: [
			(pi) => {
				pi.on("before_provider_request", ({ payload }) => ({
					...(payload as object),
					service_tier: "priority",
					...(reroute ? { model: "other" } : {}),
				}));
			},
		],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		model,
		settingsManager: settings,
		sessionManager: SessionManager.inMemory(dir),
		resourceLoader: loader,
	});
	sessions.push(session);
	session.persistent.set(true);
	await session.prompt("Original route");
	expect(requests[0]).toMatchObject({ service_tier: "priority", reasoning: { effort: "disabled" } });
	reroute = true;
	await session.prompt("Changed route");
	expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
	expect(session.persistent.status?.enabled).toBe(false);
});

it("does not reuse a relay's connection or private Codex inputs after changing routes", async () => {
	const urls: string[] = [];
	const relay = { ...model, baseUrl: "https://relay.invalid" };
	vi.stubGlobal(
		"WebSocket",
		class extends Socket {
			constructor(url: string) {
				super();
				urls.push(url);
			}
		},
	);
	const session = await coding();
	await session.setModel(relay);
	await session.prompt("First");
	await session.setModel(model);
	session.persistent.set(true);
	await session.prompt("Second");
	expect(urls).toEqual(["wss://relay.invalid/codex/responses", "wss://chatgpt.com/backend-api/codex/responses"]);
	expect(requests[1].previous_response_id).toBeUndefined();
	await session.setModel(relay);
	expect(session.persistent.status).toBeUndefined();
	expect(() => session.persistent.set(true)).toThrow();
});

it("resumes the latest explicit model even if the old reply finished after switching", async () => {
	const other = { ...model, id: "gpt-6.2-astra" };
	runtime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, models: [model, other] });
	const session = await coding(SessionManager.create(dir, dir));
	await session.setModel(other);
	const sent = Promise.withResolvers<() => void>();
	const send = vi.spyOn(Socket.prototype, "send").mockImplementationOnce(function (this: Socket, body: string) {
		sent.resolve(() => this.send(body));
	});
	const run = session.prompt("Wait for this reply");
	const answer = await sent.promise;
	send.mockRestore();
	await session.setModel(model);
	session.persistent.set(true);
	answer();
	await run;
	expect(session.messages.at(-1)).toMatchObject({ role: "assistant", model: other.id });
	const { session: restored } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		settingsManager: settings,
		sessionManager: SessionManager.open(session.sessionFile!, dir),
	});
	sessions.push(restored);
	expect(restored.model?.id).toBe(model.id);
	expect(restored.persistent.status?.enabled).toBe(true);
});

it("reopens on the selected model with persistent mode enabled after stopping an older model's tool", async () => {
	const other = { ...model, id: "gpt-6.2-astra" };
	runtime.registerProvider(model.provider, { api: model.api, baseUrl: model.baseUrl, models: [model, other] });
	const session = await coding(SessionManager.create(dir, dir), ["sleep"]);
	await session.setModel(other);
	const started = Promise.withResolvers<void>();
	extension.mockImplementationOnce(async () => {
		started.resolve();
		await new Promise<void>((resolve) =>
			session.agent.signal?.addEventListener("abort", () => resolve(), { once: true }),
		);
		throw new Error("Operation aborted");
	});
	replies.push("ordinarySleep");
	const run = session.prompt("Wait for the operation");
	await started.promise;
	await session.setModel(model);
	session.persistent.set(true);
	session.clearQueue();
	await session.abort();
	await run;

	expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	const { session: restored } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		modelRuntime: runtime,
		settingsManager: settings,
		sessionManager: SessionManager.open(session.sessionFile!, dir),
	});
	sessions.push(restored);
	expect(restored.model?.id).toBe(model.id);
	expect(restored.persistent.status?.enabled).toBe(true);
});

it("renews after twelve hours and releases the wait and per-turn budget on abort and on failure", async () => {
	const session = await coding();
	vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T08:00:00Z"));
	session.persistent.set(true);
	replies.push("sleep", "sleep", "error");
	const run = session.prompt("Wait for the operation");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBe("2026-10-01T20:00:00.000Z"));
	// Only steering is due now: a follow-up must not cause a tight sleep/retry loop.
	await session.followUp("Read after completion");
	expect(session.persistent.status?.waitingUntil).toBe("2026-10-01T20:00:00.000Z");
	vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-01T20:00:00Z"));
	session.persistent.wake();
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBe("2026-10-02T08:00:00.000Z"));
	expect(session.persistent.status?.deadline).toBe("2026-10-02T20:00:00.000Z");
	expect(text(requests[1])).toContain("2026-10-02 20:00:00 UTC");
	session.clearQueue();
	await session.abort();
	await run;
	expect(session.persistent.status).toEqual({ enabled: true, overridesThinking: true });
	await session.prompt("Fail now");
	expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
	expect(session.persistent.status).toEqual({ enabled: true, overridesThinking: true });
});

it("navigating to a Work message does not offer to resend it as the owner's words", async () => {
	const manager = SessionManager.inMemory(dir);
	const session = await coding(manager);
	for (const type of ["dock-work-message", "dock-tools-watch"]) {
		const incoming = manager.appendCustomMessageEntry(type, "Secret reviewer text", true);
		manager.appendCustomEntry("later");
		expect((await session.navigateTree(incoming)).editorText).toBeUndefined();
		expect(manager.getLeafId()).toBe(incoming);
	}
});

function endAfterTool(session: AgentSession) {
	const finish = session.agent.finishTurn;
	session.agent.finishTurn = async (turn, signal) => {
		const decision = await finish?.(turn, signal);
		return decision ?? (turn.toolResults.length ? { action: "end" } : undefined);
	};
}

async function sleepAboveThreshold(onReady?: (session: AgentSession) => void) {
	settings = SettingsManager.inMemory({ compaction: { reserveTokens: 16384, keepRecentTokens: 10 } });
	const session = await coding();
	session.persistent.set(true);
	await session.prompt("Earlier work that can be summarized");
	onReady?.(session);
	replies.push({ reply: "sleep", usage: aboveThreshold });
	const run = session.prompt("Check the progress of the job and wait for it");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	return { session, run };
}

it("stopping a wait saves the tool result without starting a summary", async () => {
	// A sleep response just over the threshold used to start a paid summary after Abort.
	const { session, run } = await sleepAboveThreshold();
	await session.abort();
	await run;
	expect(requests.map((request) => request.reasoning.effort)).toEqual(["disabled", "disabled"]);
	expect(session.messages.filter((message) => message.role === "toolResult")).toMatchObject([
		{ toolName: "sleep", toolCallId: "call_2|fc_2" },
	]);
});

it("stopping a wait with a pending user follow-up starts only that task with a fresh budget", async () => {
	const session = await coding();
	session.persistent.set(true);
	vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T08:00:00Z"));
	const settled: boolean[] = [];
	session.subscribe((event) => {
		if (event.type === "agent_settled") settled.push(event.aborted);
	});
	replies.push("sleep", "sleep");
	const run = session.prompt("Monitor the job");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	await session.followUp("Read the new report");
	vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-01T09:00:00Z"));
	const stopped = session.abort();
	await run;
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBe("2026-10-01T21:00:00.000Z"));
	try {
		// The stop receipt belongs to the first task, not the new twelve-hour wait.
		expect(await Promise.race([stopped, Promise.resolve("still waiting")])).toBeUndefined();
		expect(settled).toEqual([true]);
		expect(requests.slice(1).map(text)).toEqual([expect.stringContaining("Read the new report")]);
		expect(text(requests[1])).toContain("2026-10-02 09:00:00 UTC");
	} finally {
		await session.steer("The report is ready");
		await session.waitForIdle();
		await stopped;
	}
	expect(text(requests[2])).toContain("The report is ready");
	expect(settled).toEqual([true, false]);
});

it("taking back steering as a wait enters compaction keeps the draft out of history", async () => {
	const { session, run } = await sleepAboveThreshold();
	let returned: string[] | undefined;
	session.subscribe((event) => {
		if (event.type !== "compaction_start") return;
		returned = session.clearQueue().steering;
		void session.abort();
	});
	await session.steer("Take this back");
	await run;
	expect(returned).toEqual(["Take this back"]);
	expect(session.messages.filter((message) => message.role === "user")).toHaveLength(2);
	expect(requests).toHaveLength(2);
});

it("taking back drafts and stopping a wait keeps accepted mail after the tool result", async () => {
	const { session, run } = await sleepAboveThreshold();
	await session.followUp("Unsent draft");
	await session.sendCustomMessage(
		{ customType: "work", content: "Job succeeded", display: true },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	expect(session.clearQueue()).toEqual({ steering: [], followUp: ["Unsent draft"] });
	await session.abort();
	await run;
	const saved = session.sessionManager.buildSessionContext().messages;
	expect(saved.filter((message) => message.role === "toolResult" || message.role === "custom")).toMatchObject([
		{ role: "toolResult", toolName: "sleep", isError: true },
		{ role: "custom", content: "Job succeeded" },
	]);
	expect(requests).toHaveLength(2);
});

it("stopping while a follow-up is being prepared keeps the mail and returns the draft", async () => {
	settings = SettingsManager.inMemory({ compaction: { reserveTokens: 16384, keepRecentTokens: 10 } });
	const session = await coding();
	session.persistent.set(true);
	await session.prompt("Earlier work that can be summarized");
	replies.push("sleep", { reply: "done", usage: aboveThreshold });
	const run = session.prompt("Wait here");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	await session.sendCustomMessage(
		{ customType: "work", content: "Job succeeded", display: true },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	await session.followUp("Draft");
	let returned: string[] | undefined;
	session.subscribe((event) => {
		if (event.type !== "compaction_start") return;
		returned = session.clearQueue().followUp;
		void session.abort();
	});
	session.persistent.wake();
	await run;
	expect(returned).toEqual(["Draft"]);
	expect(session.messages.at(-1)).toMatchObject({ role: "custom", content: "Job succeeded" });
});

it("manual compaction stops the wait but keeps the draft and accepted mail", async () => {
	const { session, run } = await sleepAboveThreshold();
	await session.followUp("Keep for later");
	await session.sendCustomMessage(
		{ customType: "work", content: "Job finished", display: true },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	await session.compact();
	await run;
	expect(session.clearQueue().followUp).toEqual(["Keep for later"]);
	expect(session.sessionManager.getEntries()).toContainEqual(
		expect.objectContaining({ type: "custom_message", content: "Job finished" }),
	);
	expect(requests.slice(2).every((request) => request.reasoning.effort === "high")).toBe(true);
});

it("an explicit end after a tool call defers compaction until the next prompt", async () => {
	const { session, run } = await sleepAboveThreshold(endAfterTool);
	session.persistent.wake();
	await run;
	expect(requests.map((request) => request.reasoning.effort)).toEqual(["disabled", "disabled"]);
	await session.prompt("New assignment");
	expect(requests[2].reasoning.effort).toBe("high");
	expect(text(requests.at(-1)!)).toContain("New assignment");
});

it("answers a queued follow-up directly when a tool ends the assignment", async () => {
	const session = await coding();
	session.persistent.set(true);
	replies.push("sleep");
	endAfterTool(session);
	const run = session.prompt("Deliver the report");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	await session.followUp("Read the feedback");
	session.persistent.wake();
	await run;
	expect(requests.slice(1).map(text)).toMatchObject([expect.stringContaining("Read the feedback")]);
});

it("cancelling a retry preserves follow-up mail without repeating the failed request", async () => {
	settings = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1000 } });
	const session = await coding();
	session.persistent.set(true);
	replies.push("overloaded");
	const run = session.prompt("Monitor the job");
	await vi.waitFor(() => expect(session.isRetrying).toBe(true));
	await session.sendCustomMessage(
		{ customType: "work", content: "Job failed", display: true },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	let draft: string[] | undefined;
	session.subscribe((event) => {
		if (event.type === "queue_update" && event.steering.length) draft = session.clearQueue().steering;
	});
	await session.steer("Withdraw this");
	session.abortRetry();
	await run;
	expect(draft).toEqual(["Withdraw this"]);
	expect(requests).toHaveLength(1);
	expect(session.messages.at(-1)).toMatchObject({ role: "custom", content: "Job failed" });
	await session.prompt("New assignment");
	expect(text(requests.at(-1)!)).not.toContain("Withdraw this");
});

it("compaction summarizes the ordinary conversation and the next request gets a fresh budget", async () => {
	settings = SettingsManager.inMemory({ compaction: { keepRecentTokens: 10 } });
	const session = await coding();
	session.persistent.set(true);
	await session.prompt("Old request");
	await session.prompt("A more recent request with a little extra content");
	await session.compact();
	const summary = requests.at(-1)!;
	expect(summary.reasoning.effort).toBe("high");
	expect(text(summary)).not.toContain("<persistent_mode>");
	replies.push("short");
	await session.prompt("Next request");
	const next = requests.at(-2)!;
	expect(requests.at(-1)?.input[0].output).toContain("completed");
	expect(next.reasoning.effort).toBe("disabled");
	expect(text(next).match(/<persistent_mode>/g)).toHaveLength(1);
});

it("delivers the full unanswered batch after compaction, even with one-at-a-time steering", async () => {
	settings = SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
	const session = await coding();
	const mail = (content: string) => ({
		customType: "dock-work-message",
		content,
		display: true,
		details: { from: { id: "sender", relation: "parent" }, recipient: "worker" },
	});
	await session.prompt("Earlier work");
	// After Stop, received mail stays readable, but no request has answered it.
	for (const item of ["QUESTION_A", "QUESTION_B"]) {
		await session.sendCustomMessage(mail(item), { triggerTurn: false });
	}
	const inbox = ["QUESTION_C", "QUESTION_D"];
	session.beforeInference = (append) => {
		for (const item of inbox.splice(0)) append(mail(item));
	};
	await session.compact();
	await session.prompt("Continue");
	expect(text(requests.at(-1)!).match(/QUESTION_./g)).toEqual([
		"QUESTION_A",
		"QUESTION_B",
		"QUESTION_C",
		"QUESTION_D",
	]);
	expect(session.sessionManager.getBranch().filter((entry) => entry.type === "custom_message")).toHaveLength(4);
});

it("the resident assistant can wake on a Work arrival and turn off during a wait", async () => {
	const session = new AssistantSession({
		sessionManager: SessionManager.inMemory(dir),
		settingsManager: settings,
		modelRuntime: runtime,
		identity: {},
		tools: [],
		selection: () => ({ model, thinkingLevel: "high" }),
		opening: async () => ({ text: "Resident", changed: false }),
		refreshOpening() {},
		status: async () => "Ready",
		sync: async () => {},
		forgotten: async () => ({ revision: 0, entryIds: [] }),
		forgottenSince: async () => [],
		handoff: { settings: async () => undefined, status() {}, tell() {}, shortLocalTime: () => "" },
		onEvent() {},
	});
	sessions.push(session);
	session.persistent.set(true);
	replies.push("sleep", "sleep");
	const run = session.prompt([{ role: "user", content: "Wait", timestamp: Date.now() }], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	expect(requests[0].reasoning.effort).toBe("disabled");
	session.arrive(
		{
			role: "custom",
			customType: "dock-work-message",
			display: true,
			content: "Work update",
			details: {
				kind: "result",
				from: { relation: "child", id: "child", name: "Reviewer" },
				recipient: "assistant",
			},
			timestamp: Date.now(),
		},
		"work",
	);
	await vi.waitFor(() => expect(text(requests[1])).toContain("Work update"));
	expect(requests[1].input).toContainEqual(
		expect.objectContaining({
			type: "agent_message",
			author: "/root/child",
			recipient: "/root/assistant",
		}),
	);
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	session.persistent.set(false);
	await run;
	expect(requests[2].reasoning.effort).toBe("high");
	expect(session.persistent.status).toEqual({ enabled: false, overridesThinking: true });
});
