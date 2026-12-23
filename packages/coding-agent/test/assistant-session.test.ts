// Exercise the resident session and the Codex transport with a scripted, offline peer.
import { tmpdir } from "node:os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { AssistantSession, ModelRuntime, SessionManager, SettingsManager } from "../src/index.ts";

const astra: Model<"openai-codex-responses"> = {
	provider: "openai-codex",
	api: "openai-codex-responses",
	id: "gpt-6.3-astra",
	name: "Astra",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
};

interface Request {
	input: { role?: string; type?: string; call_id?: string; output?: string; content?: string | { text: string }[] }[];
}

const requests: Request[] = [];
const replies: (string | { calls: string[]; tokens: number })[] = [];

class Socket extends EventTarget {
	constructor() {
		super();
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}

	send(body: string): void {
		const n = requests.push(JSON.parse(body));
		const reply = replies.shift() ?? "done";
		const send = (event: object) => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
		queueMicrotask(() => {
			if (reply === "503") {
				send({
					type: "response.failed",
					response: { status: "failed", error: { code: "server_error", message: "503 Service Unavailable" } },
				});
				return;
			}
			const items =
				typeof reply === "string"
					? [
							{
								type: "message",
								role: "assistant",
								id: `msg_${n}`,
								content: [{ type: "output_text", text: reply }],
							},
						]
					: reply.calls.map((id) => ({
							type: "function_call",
							id: `fc_${id}`,
							call_id: id,
							...(id === "wait"
								? { namespace: "clock", name: "sleep", arguments: '{"duration_ms":43200000}' }
								: { name: "probe", arguments: "{}" }),
						}));
			for (const [output_index, item] of items.entries()) {
				send({ type: "response.output_item.added", item, output_index });
				send({ type: "response.output_item.done", item, output_index });
			}
			const tokens = typeof reply === "string" ? 100 : reply.tokens;
			send({
				type: "response.completed",
				response: {
					id: `resp_${n}`,
					status: "completed",
					usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens },
				},
			});
		});
	}

	close(): void {}
}

function text(request: Request) {
	return request.input
		.flatMap(({ content }) => (typeof content === "string" ? [content] : (content?.map(({ text }) => text) ?? [])))
		.join("\n");
}

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: Date.now() });
const mail: AgentMessage = {
	role: "custom",
	display: true,
	customType: "dock-work-message",
	content: "Peer report",
	details: { from: { id: "peer", relation: "peer" }, recipient: "assistant" },
	timestamp: Date.now(),
};
const sleep = { calls: ["wait"], tokens: 100 };
let model: typeof astra | undefined;
let session: AssistantSession;
let history: SessionManager;
let retrying: PromiseWithResolvers<void>;
let hidden: string[];
let readingSettings: Promise<void> | undefined;
let probing: Promise<void> | undefined;
let opening: Promise<void> | undefined;

// Session settlement and the offline peer both run on the microtask queue.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(async () => {
	vi.stubGlobal("WebSocket", Socket);
	vi.stubGlobal("fetch", () => {
		throw new Error("Unexpected HTTP");
	});
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }),
	).toString("base64");
	const modelRuntime = await ModelRuntime.create({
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
		resolveCodexInputs: () => ({ persistent: true, agentMessage: true }),
	});
	model = undefined;
	history = SessionManager.inMemory(tmpdir());
	retrying = Promise.withResolvers();
	hidden = [];
	readingSettings = undefined;
	probing = undefined;
	opening = undefined;
	session = new AssistantSession({
		sessionManager: history,
		settingsManager: SettingsManager.inMemory({ transport: "websocket" }),
		modelRuntime,
		identity: {},
		tools: [
			{
				name: "probe",
				label: "Probe",
				description: "Check work",
				parameters: Type.Object({}),
				async execute(id) {
					if (probing) await probing;
					return { content: [{ type: "text", text: `${id} ${"x".repeat(240)}` }], details: {} };
				},
			},
		],
		selection: () => ({ model, thinkingLevel: "high" }),
		opening: async () => {
			if (opening) await opening;
			return { text: "Resident", changed: false };
		},
		refreshOpening() {},
		status: async () => ({ content: "Ready", details: { source: "work-reference" } }),
		sync: async () => {},
		forgotten: async () => ({ revision: 0, entryIds: hidden }),
		forgottenSince: async () => [],
		handoff: {
			settings: async () => {
				if (readingSettings) await readingSettings;
				return {
					startTokens: 4000,
					keepRecentTokens: 50,
					prompt: "Summarize pending tasks and permissions",
				};
			},
			status() {},
			tell() {},
			shortLocalTime: () => "",
		},
		onEvent(event) {
			if (event.type === "auto_retry_start") retrying.resolve();
		},
	});
	model = astra;
	await session.modelSelected();
	session.persistent.set(true);
});

afterEach(async () => {
	await session.dispose();
	requests.length = replies.length = 0;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("saves the source of an opening status without giving its private reference to the model", async () => {
	await session.prompt([user("Progress?")], "prompt");
	expect(text(requests[0])).toContain("Ready");
	expect(text(requests[0])).not.toContain("work-reference");
	expect(history.getBranch()).toContainEqual(
		expect.objectContaining({
			customType: "assistant-status",
			content: "Ready",
			details: { source: "work-reference" },
		}),
	);
});

it("stopping a wait that just crossed the handoff threshold defers the paid summary until new input", async () => {
	await session.prompt([user("Earlier task")], "prompt");
	replies.push({ ...sleep, tokens: 4200 });
	const run = session.prompt([user("Watch the job")], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	expect(requests).toHaveLength(2);
	await session.abort();
	await run;
	await flush();
	expect(requests.slice(2).map(text)).toEqual([]);

	await session.prompt([user("Resume")], "prompt");
	await flush();
	expect(requests.slice(2).map(text).join("\n")).toContain("Summarize pending tasks");
});

it("late settings cannot start a paid handoff after stopping a wait", async () => {
	await session.prompt([user("Earlier task")], "prompt");
	const settings = Promise.withResolvers<void>();
	readingSettings = settings.promise;
	replies.push(sleep);
	const run = session.prompt([user("x".repeat(15_000))], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	await session.abort();
	await run;
	settings.resolve();
	await flush();
	expect(requests.slice(2).map(text)).toEqual([]);
});

it("a background summary leaves the wait alone and is still adopted when the user stops", async () => {
	await session.prompt([user("Earlier task")], "prompt");
	const settings = Promise.withResolvers<void>();
	readingSettings = settings.promise;
	replies.push(sleep, "Background summary");
	const run = session.prompt([user("x".repeat(15_000))], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	settings.resolve();
	await flush();
	expect(text(requests[2])).toContain("Summarize pending tasks");
	expect(session.persistent.status?.waitingUntil).toBeDefined();
	await session.abort();
	await run;
	await flush();
	expect(history.buildSessionContext().messages[0]).toMatchObject({
		role: "compactionSummary",
		summary: "Background summary",
	});
});

it.each(["before", "during"])(
	"a manual summary ready %s sleep carries the conversation past the wait",
	async (when) => {
		await session.prompt([user("Earlier task")], "prompt");
		const probe = Promise.withResolvers<void>();
		if (when === "before") probing = probe.promise;
		replies.push({ calls: ["check", "wait"], tokens: 100 }, "Manual summary");
		const run = session.prompt([user("Watch the job")], "prompt");
		await flush();
		const compact = session.handoff.compact("Keep the earlier task");
		void compact.catch(() => {});
		await flush();
		probe.resolve();
		await flush();
		expect(text(requests[2])).toContain("Keep the earlier task");
		expect(requests).toHaveLength(4);
		expect(text(requests[3])).toContain("Manual summary");
		expect(requests[3].input.some(({ output }) => output?.includes("interrupted"))).toBe(true);
		expect((await compact).summary).toBe("Manual summary");
		await run;
	},
);

it("stopping returns while the queued question waits with a fresh signal and deadline", async () => {
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T08:00:00Z"));
	replies.push(sleep, sleep);
	const run = session.prompt([user("Watch the job")], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	const signal = session.signal;
	session.enqueue(user("Watch a different job"), "followUp");
	clock.mockReturnValue(Date.parse("2026-10-01T09:00:00Z"));
	let stopped = false;
	const stop = session.abort().then(() => {
		stopped = true;
	});
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBe("2026-10-01T21:00:00.000Z"));
	expect(stopped).toBe(true);
	expect(signal?.aborted).toBe(true);
	expect(session.signal).not.toBe(signal);
	expect(session.persistent.status?.deadline).toBe("2026-10-02T09:00:00.000Z");
	expect(text(requests[1])).toContain("Watch a different job");
	await session.abort();
	await stop;
	await run;
});

it("taking back a draft while the new turn is opening leaves the mail in history", async () => {
	replies.push(sleep);
	const run = session.prompt([user("Watch the job")], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	session.enqueue(user("Queued question"), "followUp");
	const gate = Promise.withResolvers<void>();
	opening = gate.promise;
	const stop = session.abort();
	await flush();
	session.arrive(mail, "work");
	session.clearQueue();
	gate.resolve();
	await stop;
	await run;
	await session.waitForIdle();
	expect(history.buildSessionContext().messages.at(-1)).toMatchObject({ content: "Peer report" });
	expect(requests).toHaveLength(1);
});

it("quitting during sleep saves unread mail but does not run a queued draft", async () => {
	replies.push(sleep);
	const run = session.prompt([user("Watch the job")], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	session.enqueue(user("Read this later"), "followUp");
	session.arrive(mail, "work", "followUp");
	await session.dispose();
	await run;
	expect(requests).toHaveLength(1);
	expect(history.buildSessionContext().messages.at(-1)).toMatchObject({ content: "Peer report" });
	expect(session.persistent.status?.waitingUntil).toBeUndefined();
});

it("cancelling a retry starts with the queued follow-up instead of repeating the failed task", async () => {
	replies.push({ calls: ["checked"], tokens: 100 }, "503");
	const run = session.prompt([user("Check this")], "prompt");
	await retrying.promise;
	session.arrive(mail, "work");
	session.enqueue(user("Change direction"), "followUp");
	await session.abort();
	await run;
	await session.waitForIdle();
	expect(text(requests[2])).toContain("Change direction");
	expect(text(requests[2])).toContain("Peer report");
	expect(requests).toHaveLength(3);
});

it("stopping while the opening loads leaves the queued draft a turn of its own", async () => {
	const run = session.prompt([user("Cancelled")], "prompt");
	session.enqueue(user("Next task"), "followUp");
	await session.abort();
	await run;
	await session.waitForIdle();
	expect(requests).toHaveLength(1);
	expect(text(requests[0])).toContain("Next task");
});

it("taking back the only draft and stopping saves other senders' input for later", async () => {
	replies.push("503");
	const run = session.prompt([user("Check this")], "prompt");
	await retrying.promise;
	session.enqueue(user("Rescinded"), "followUp");
	session.arrive(mail, "work");
	session.arrive(
		{ role: "user", origin: { type: "agent", author: "other" }, content: "Other agent", timestamp: Date.now() },
		"other",
	);
	session.arrive(
		{ role: "custom", customType: "assistant-reminder", content: "Wake up", display: true, timestamp: Date.now() },
		"reminder",
	);
	session.clearQueue();
	await session.abort();
	await run;
	expect(requests).toHaveLength(1);
	await session.prompt([user("Resume")], "prompt");
	expect(text(requests[1])).toContain("Peer report");
	expect(text(requests[1])).toContain("Other agent");
	expect(text(requests[1])).toContain("Wake up");
	expect(text(requests[1])).not.toContain("Rescinded");
});

it("mail received without a model reaches the next reply even when the opening stays the same", async () => {
	await session.prompt([user("First")], "prompt");
	model = undefined;
	await session.modelSelected(astra);
	session.arrive(mail, "work");
	model = astra;
	await session.modelSelected();
	expect(session.persistent.status?.enabled).toBe(false);
	await session.prompt([user("What came in?")], "prompt");
	expect(text(requests[1])).toContain("Peer report");
});

it("one long task hands over completed work twice, keeps the last tool batch and wakes on new input", async () => {
	hidden.push(history.appendMessage({ role: "user", content: "Forgotten text", timestamp: Date.now() }));
	replies.push(
		{ calls: ["first"], tokens: 4200 },
		{ calls: ["second", "parallel"], tokens: 6200 },
		"Continue checking, no publishing",
		{ calls: ["third"], tokens: 4200 },
		{ calls: ["fourth"], tokens: 6200 },
		"Still checking, no publishing",
		sleep,
	);
	const now = Date.now() + 300_000;
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	session.persistent.onChange = () => {
		if (session.persistent.status?.deadline) clock.mockReturnValue(now + 60_000);
	};
	const run = session.prompt([user("Check only, do not publish"), mail], "prompt");
	await vi.waitFor(() => expect(session.persistent.status?.waitingUntil).toBeDefined());
	const first = requests[2];
	expect(text(first)).toContain("Summarize pending tasks and permissions");
	expect(text(first)).toContain("[User]: Check only, do not publish");
	expect(text(first)).toContain("[Agent message]");
	expect(text(first)).toContain("Peer report");
	expect(text(first)).not.toContain("Forgotten text");
	expect(text(first)).toContain("first");
	expect(text(first)).not.toContain("parallel");
	const resumed = requests[3];
	expect(text(resumed)).toContain("Continue checking, no publishing");
	expect(resumed.input.flatMap(({ type, call_id }) => (call_id ? [[type, call_id]] : []))).toEqual([
		["function_call", "second"],
		["function_call", "parallel"],
		["function_call_output", "second"],
		["function_call_output", "parallel"],
	]);
	expect(text(requests[5])).toContain("Continue checking, no publishing");
	expect(text(requests[6])).toContain("Still checking, no publishing");
	expect(text(requests[6])).toContain("<persistent_mode>");
	expect(session.persistent.status?.deadline).toBe(new Date(now + 24 * 3_600_000).toISOString());
	session.enqueue(user("Please report now"), "steer");
	await run;
	expect(text(requests[7])).toContain("Please report now");
	expect(requests[7].input.some(({ output }) => output?.includes("interrupted"))).toBe(true);
	expect(session.persistent.status?.deadline).toBeUndefined();
});
