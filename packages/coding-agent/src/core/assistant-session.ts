/**
 * Resident mode of the session engine. It opens one append-only conversation.
 * The owner supplies memory, status and explicitly enabled tools; no project
 * discovery, coding commands or shell tools are loaded by this mode.
 */
import type { Agent, AgentEvent, AgentMessage, AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type ClientIdentity,
	clampThinkingLevel,
	cleanupSessionResources,
	createInitialSystemMessage,
	type Model,
	toToolDeclaration,
} from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
	DOCK_NOTE_TYPE,
	Handoff,
	type HandoffDeps,
	type HandoffRecord,
	rewriteWithoutPrompt,
	STATUS_NOTE_TYPE,
} from "./assistant-handoff.ts";
import { type AssistantToolModules, AssistantTools } from "./assistant-tools.ts";
import { convertToLlm } from "./messages.ts";
import { PersistentSession } from "./persistent.ts";
import { appendSessionMessage, createSessionAgent, type SessionServices } from "./session-agent.ts";
import { canRetryReply, SessionRetry, type SessionRetryEvent } from "./session-retry.ts";
import { SessionToolHooks } from "./session-tool-hooks.ts";
import { createReadOnlyTools } from "./tools/index.ts";

/** A reply that failed for a passing reason is asked for again this many times, waiting longer each time. */
const RETRY_DELAYS_MS = [2_000, 6_000, 15_000];

/** What an entry her owner had her forget says in her conversation from then on. */
const FORGOTTEN_NOTE = "（这一条里的事主人让我忘掉了。）";

// Mail may occupy a user slot in the transcript, but it is not a queued draft.
function isDraft(message: AgentMessage): boolean {
	return message.role === "user" && message.origin === undefined;
}

export type AssistantSessionEvent =
	| AgentEvent
	| SessionRetryEvent
	| { type: "context_changed" }
	| { type: "agent_settled"; aborted: boolean; error?: string };

export interface AssistantSessionOptions extends SessionServices {
	identity: ClientIdentity;
	tools: AgentTool[];
	selection(): { model: Model<Api> | undefined; thinkingLevel: ThinkingLevel };
	opening(): Promise<{ text: string; changed: boolean }>;
	refreshOpening(): void;
	/** Optional source references stay in the private session so forgetting can also hide a copied status. */
	status(wokenBy: string): Promise<string | { content: string; details: unknown }>;
	sync(): Promise<void>;
	forgotten(): Promise<{ revision: number; entryIds: string[] }>;
	forgottenSince(since: number): Promise<string[]>;
	handoff: Pick<HandoffDeps, "settings" | "status" | "tell" | "shortLocalTime">;
	onEvent(event: AssistantSessionEvent): void;
}

type ReplyInput = { messages: AgentMessage[]; wokenBy: string } | "queue";

export class AssistantSession {
	private readonly options: AssistantSessionOptions;
	private readonly agent: Agent;
	private readonly retry: SessionRetry;
	readonly persistent: PersistentSession;
	readonly handoff: Handoff;
	private contextReady = false;
	private forgottenSeen = new Set<string>();
	private forgettingRevision?: number;
	private forgetting = false;
	private settling: Promise<void> = Promise.resolve();
	private running?: Promise<void>;
	private stopRequested = false;
	private disposed = false;
	private readonly builtinTools: AgentTool[];
	readonly extensions = new AssistantTools();

	constructor(options: AssistantSessionOptions) {
		this.options = options;
		this.builtinTools = [...createReadOnlyTools(options.sessionManager.getCwd()), ...options.tools];
		this.retry = new SessionRetry(options.onEvent);
		this.handoff = new Handoff({
			...options.handoff,
			branch: () => this.session.getBranch(),
			contextWindow: () => this.model?.contextWindow ?? 0,
			complete: (system, prompt, signal) => this.complete(system, prompt, signal),
			forgotten: () => this.forgottenEntries(),
			ready: () => {
				if (!this.running) this.settleSoon("handoff");
				else if (this.handoff.manualReady) this.persistent.wake();
			},
		});
		this.agent = createSessionAgent({
			mode: "assistant",
			extensionRunnerRef: this.extensions,
			sessionManager: options.sessionManager,
			settingsManager: options.settingsManager,
			modelRuntime: options.modelRuntime,
			initialState: { tools: this.builtinTools },
			identity: options.identity,
			wrapPayload: options.wrapPayload,
			// Only a high-water request waits for writing. A ready manual record can
			// also take its place here, after all the preceding tool results arrived.
			prepareRequest: async ({ context }, signal) => {
				const tokens = estimateContextTokens(convertToLlm(context.messages)).tokens;
				this.handoff.consider(tokens);
				const required = this.handoff.mustWait(tokens);
				if (required) {
					// Stop does not wait for the record: the request that follows ends at once.
					if (signal?.aborted) return undefined;
					const stopped = Promise.withResolvers<void>();
					const release = () => stopped.resolve();
					signal?.addEventListener("abort", release, { once: true });
					try {
						await Promise.race([this.handoff.require(tokens), stopped.promise]);
					} finally {
						signal?.removeEventListener("abort", release);
					}
					if (signal?.aborted) return undefined;
				}
				if (
					(required || this.handoff.manualReady) &&
					(await this.handoff.adopt((record) => this.takeOver(record, true)))
				) {
					context = { ...context, messages: [...this.agent.state.messages] };
				}
				// Each request (including retries) takes the latest choice; one already in flight is left alone.
				return { ...this.options.selection(), context };
			},
		});

		new SessionToolHooks(
			"assistant",
			this.agent,
			options.settingsManager,
			() => this.extensions.current,
			() => this.model,
		);
		this.persistent = new PersistentSession(this.agent, this.session, () => this.model);
		// The record may be ready before the model's sleep call reaches execution.
		this.persistent.hasPendingInput = () => this.handoff.manualReady;
		this.agent.subscribe((event) => this.observe(event));
	}

	private get session() {
		return this.options.sessionManager;
	}
	private get model() {
		return this.options.selection().model;
	}
	get signal() {
		return this.agent.signal;
	}
	get isStreaming(): boolean {
		return this.running !== undefined;
	}
	get tools(): readonly AgentTool[] {
		return this.agent.state.tools;
	}
	get reservedTools(): readonly AgentTool[] {
		return this.builtinTools;
	}

	/** The owner has applied the initial selection or changed it for subsequent requests. */
	async modelSelected(previousModel?: Model<Api>): Promise<void> {
		this.persistent.modelChanged();
		const model = this.model;
		if (model) await this.extensions.modelSelected(model, previousModel);
	}

	async setExtensionTools(
		tools: AgentTool[],
		modules: AssistantToolModules,
		reason: "startup" | "reload",
	): Promise<void> {
		await this.extensions.close("reload");
		const fixed = [...this.builtinTools, ...tools];
		const install = (extra: AgentTool[]) => {
			this.agent.state.tools = extra.length ? [...fixed, ...extra] : fixed;
			this.invalidateContext();
		};
		install([]);
		if (modules.paths.length) await this.extensions.open(modules, this.options, this.agent, install, reason);
	}

	invalidateContext(): void {
		this.contextReady = false;
	}
	memoryChanged(): void {
		this.forgetting = true;
	}
	retryHandoff(): Promise<string> {
		return this.handoff.retryNow(estimateContextTokens(convertToLlm(this.agent.state.messages)).tokens);
	}

	async waitForIdle(): Promise<void> {
		await this.running;
	}

	enqueue(message: AgentMessage, delivery: "steer" | "followUp"): void {
		if (delivery === "steer") this.agent.steer(message);
		else this.agent.followUp(message);
	}

	/** Work results and reminders are not drafts; taking drafts back must never lose them. */
	arrive(message: AgentMessage, wokenBy: string, delivery: "steer" | "followUp" = "steer"): void {
		if (this.running) {
			this.enqueue(message, delivery);
			return;
		}
		if (!this.disposed && this.model) {
			void this.prompt([message], wokenBy);
			return;
		}
		this.recordUnanswered(message);
	}

	clearQueue(): void {
		// Leave accepted mail in the loop, not between a tool call and its result.
		this.agent.takeQueuedMessages(isDraft);
	}

	/** Save an incoming message without starting a reply, e.g. while reloading the resident's tools. */
	recordUnanswered(message: AgentMessage): void {
		this.observe({ type: "message_start", message });
		this.observe({ type: "message_end", message });
		// The agent did not run. Keep its cached context in step with the session file.
		this.agent.state.messages.push(message);
	}

	private saveQueuedMail(): void {
		const mail = this.agent.takeQueuedMessages((message) => !isDraft(message));
		for (const message of mail) this.recordUnanswered(message);
	}

	async abort(): Promise<void> {
		this.handoff.abortPending();
		if (!this.running) return;
		this.stopRequested = true;
		this.retry.abort();
		this.agent.abort();
		await this.running;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.handoff.stop();
		try {
			await this.abort();
		} finally {
			await this.extensions.close("quit");
			cleanupSessionResources(this.session.getSessionId());
		}
	}

	prompt(messages: AgentMessage[], wokenBy: string): Promise<void> {
		return this.start({ messages, wokenBy });
	}

	private start(input: ReplyInput): Promise<void> {
		if (this.disposed) throw new Error("The assistant is shutting down");
		if (this.running) throw new Error("The assistant is already replying");
		this.stopRequested = false;
		const run = this.respond(input).then(
			() => this.settled(),
			(err: unknown) => this.settled(err instanceof Error ? err.message : String(err)),
		);
		this.running = run;
		return run;
	}

	private settled(error?: string): void {
		const aborted = this.stopRequested;
		if (aborted || error !== undefined) this.saveQueuedMail();
		this.running = undefined;
		this.persistent.settled();
		this.stopRequested = false;
		if (aborted) this.retry.cancelled();
		else this.retry.end(false, error);
		this.options.onEvent({ type: "agent_settled", aborted, ...(error === undefined ? {} : { error }) });
		this.settleSoon(aborted ? "abort" : "reply");
		// Only unretracted drafts can start again. The cancelled reply (including
		// its clock and abort promise) must not extend into that separate run.
		if (aborted && !this.disposed && !this.running && this.agent.hasQueuedMessages(isDraft)) {
			void this.start("queue");
		}
	}

	private async respond(input: ReplyInput): Promise<void> {
		const { model, thinkingLevel } = this.options.selection();
		if (!model) return;
		await this.settling;
		void this.options.sync();
		await this.dropForgotten().catch(() => {});
		await this.leadWithOpening();
		const status = input === "queue" ? undefined : await this.options.status(input.wokenBy).catch(() => undefined);
		if (status !== undefined) {
			const { content, details } = typeof status === "string" ? { content: status, details: undefined } : status;
			this.session.appendCustomMessageEntry(STATUS_NOTE_TYPE, content, false, details);
			this.agent.state.messages = [
				...this.agent.state.messages,
				{ role: "custom", customType: STATUS_NOTE_TYPE, content, details, display: false, timestamp: Date.now() },
			];
		}
		this.agent.state.model = model;
		this.agent.state.thinkingLevel = clampThinkingLevel(model, thinkingLevel);
		if (input === "queue") {
			// Keep drafts retractable through opening preparation. Never resume a
			// cancelled retry from the user message or tool result at the tail.
			this.stopRequested ||= !this.agent.hasQueuedMessages(isDraft);
			if (this.stopRequested) return;
			await this.agent.continue({ from: "queue" });
		} else if (this.stopRequested) {
			this.options.onEvent({ type: "agent_start" });
			for (const message of input.messages) this.recordUnanswered(message);
		} else await this.agent.prompt(input.messages);
		while (!this.stopRequested) {
			const last = this.agent.state.messages.at(-1);
			const delay = RETRY_DELAYS_MS[this.retry.attempt];
			if (
				last?.role === "assistant" &&
				delay !== undefined &&
				canRetryReply(last, (this.options.modelRuntime.getModel(last.provider, last.model) ?? model).contextWindow)
			) {
				const retry = await this.retry.prepare(last, RETRY_DELAYS_MS.length, delay, (failed) =>
					this.leaveOutOfContext(failed),
				);
				if (retry && !this.stopRequested) {
					await this.agent.continue();
					continue;
				}
			} else if (last?.role === "assistant" && last.stopReason === "error") this.retry.end(false, last.errorMessage);
			else this.retry.end(true);
			if (this.stopRequested || !this.agent.hasQueuedMessages()) break;
			await this.agent.continue({ from: "queue" });
		}
	}

	private leaveOutOfContext(failed: AssistantMessage): void {
		const messages = this.agent.state.messages;
		if (messages.at(-1) === failed) this.agent.state.messages = messages.slice(0, -1);
		const entry = this.session.getLeafEntry();
		if (entry?.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error")
			this.session.appendContextEdit(entry.id, null);
	}

	private observe(event: AgentEvent): void {
		if (event.type === "message_end") {
			if (event.message.role !== "system") appendSessionMessage(this.session, event.message);
		}
		this.options.onEvent(event);
	}

	async reload(): Promise<void> {
		this.handoff.discard();
		this.options.refreshOpening();
		await this.dropForgotten().catch(() => {});
		this.contextReady = false;
	}

	private settleSoon(reason: "reply" | "abort" | "handoff"): void {
		this.settling = this.settling.then(() => this.settleContext(reason === "reply")).catch(() => {});
	}

	/**
	 * Between replies: her words reach Main, what she just forgot leaves what the model is given, and
	 * a hand-over record that is ready takes its place, or one is started when the conversation is long.
	 */
	private async settleContext(considerHandoff: boolean): Promise<void> {
		if (this.disposed) return;
		if (this.forgetting) {
			this.forgetting = false;
			// Main hides the exchange she was asked in once it has it; then what is hidden leaves her context.
			await this.options.sync();
			// The record under way may tell what she just forgot: it is written again from what is left.
			this.handoff.discard();
			await this.dropForgotten();
		} else void this.options.sync();
		if (this.running !== undefined) return;
		const adoption = this.handoff.adopt((record) => this.takeOver(record));
		if (adoption !== undefined) await adoption;
		else if (considerHandoff && this.contextReady)
			this.handoff.consider(estimateContextTokens(convertToLlm(this.agent.state.messages)).tokens);
	}

	/**
	 * Puts a finished hand-over record in place of the conversation before it, loads her persona and
	 * memories anew (the model's cached prefix is lost at this point anyway) and rebuilds what the
	 * model is given. False when the record was thrown away instead.
	 */
	private async takeOver(record: HandoffRecord, insideReply = false): Promise<boolean> {
		const forgotten = await this.forgottenEntries();
		const branch = this.session.getBranch();
		const keptFrom = branch.findIndex((entry) => entry.id === record.firstKeptEntryId);
		const kept = new Set(branch.slice(Math.max(0, keptFrom)).map((entry) => entry.id));
		// Something forgotten since writing began lies in what the record tells: it is written again.
		// What is forgotten leaves her context between replies, never under a reply in progress.
		if (keptFrom < 0 || forgotten?.some((id) => !record.forgottenAtStart.has(id) && !kept.has(id))) {
			if (!insideReply) await this.dropForgotten(forgotten);
			return false;
		}
		if (!this.handoff.beginCommit(record)) return false;
		this.session.appendCompaction(record.summary, record.firstKeptEntryId, record.tokensBefore);
		cleanupSessionResources(this.session.getSessionId());
		if (!insideReply) await this.dropForgotten(forgotten);
		this.options.refreshOpening();
		this.contextReady = false;
		await this.leadWithOpening();
		this.options.onEvent({ type: "context_changed" });
		void this.options.sync();
		return true;
	}

	/** One request to her model outside the conversation. */
	private async complete(system: string, prompt: string, signal: AbortSignal): Promise<string> {
		const model = this.model;
		if (model === undefined) throw new Error("没有可用的模型");
		const reply = await this.options.modelRuntime.completeSimple(
			model,
			{ systemPrompt: system, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
			{ signal, identity: this.options.identity, onPayload: this.options.wrapPayload?.(undefined) },
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted")
			throw new Error(reply.errorMessage ?? "模型没有回答");
		if (reply.stopReason === "length") throw new Error("模型的回答被截断了");
		return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
	}

	// ---- Forgetting ---------------------------------------------------------------------------------

	/** The entries of this conversation her owner had her forget, or undefined when Main does not answer. */
	private async forgottenEntries(): Promise<string[] | undefined> {
		try {
			const result = await this.options.forgotten();
			if (this.forgettingRevision !== undefined && result.revision !== this.forgettingRevision) {
				// The opening can contain a resident memory or timeline line from another conversation.
				// Forgetting in the UI and forgetting through a tool must both evict that cached text.
				this.options.refreshOpening();
				this.contextReady = false;
				this.handoff.discard();
			}
			this.forgettingRevision = result.revision;
			return result.entryIds;
		} catch {
			return undefined;
		}
	}

	/**
	 * What Main hides because her owner had her forget it also leaves what the model is given: each
	 * such entry still in front of her says only that it was forgotten, and a hand-over record written
	 * before the forgetting is rewritten without it. The conversation file keeps what was said.
	 */
	private async dropForgotten(known?: string[]): Promise<void> {
		const forgotten = known ?? (await this.forgottenEntries());
		if (forgotten === undefined || forgotten.every((id) => this.forgottenSeen.has(id))) return;
		const hidden = new Set(forgotten);
		const branch = this.session.getBranch();
		const edited = new Set(branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
		let changed = false;
		// Main keeps no results of her own memory tools, yet they repeat what was remembered: the results
		// of a forgotten message's calls go with it.
		const forgottenCalls = new Set<string>();
		for (const entry of this.session.buildContextEntries()) {
			const message = entry.type === "message" ? entry.message : undefined;
			const forgottenResult = message?.role === "toolResult" && forgottenCalls.has(message.toolCallId);
			if (message?.role === "assistant" && hidden.has(entry.id))
				for (const block of message.content) if (block.type === "toolCall") forgottenCalls.add(block.id);
			if ((!hidden.has(entry.id) && !forgottenResult) || edited.has(entry.id)) continue;
			if (entry.type === "custom_message" || message?.role === "user")
				this.session.appendContextEdit(entry.id, { content: FORGOTTEN_NOTE });
			else if (message?.role === "toolResult")
				this.session.appendContextEdit(entry.id, { content: [{ type: "text", text: FORGOTTEN_NOTE }] });
			else if (message?.role === "assistant") {
				// Her calls keep their place, so their results still belong to something; what they carried goes.
				const calls = message.content.flatMap((block) =>
					block.type === "toolCall" ? [{ ...block, arguments: {} }] : [],
				);
				this.session.appendContextEdit(entry.id, { content: [{ type: "text", text: FORGOTTEN_NOTE }, ...calls] });
			} else continue;
			changed = true;
		}
		const rewrite = await this.rewriteRecord(hidden);
		if (rewrite === "rewritten") changed = true;
		if (rewrite !== "failed") this.forgottenSeen = hidden;
		if (!changed) return;
		this.contextReady = false;
		this.options.onEvent({ type: "context_changed" });
	}

	/** The hand-over record in use, when it was written before something in this conversation was forgotten, is rewritten without it. */
	private async rewriteRecord(hidden: ReadonlySet<string>): Promise<"rewritten" | "unneeded" | "failed"> {
		const record = this.session.buildContextEntries()[0];
		if (record?.type !== "compaction" || !hidden.has(record.id)) return "unneeded";
		try {
			const texts = await this.options.forgottenSince(Date.parse(record.timestamp));
			if (texts.length === 0) return "unneeded";
			const { system, prompt } = rewriteWithoutPrompt(record.summary, texts);
			const rewritten = (await this.complete(system, prompt, new AbortController().signal)).trim();
			if (rewritten.length === 0) return "failed";
			this.session.appendCompaction(rewritten, record.firstKeptEntryId, record.tokensBefore);
			cleanupSessionResources(this.session.getSessionId());
			return "rewritten";
		} catch {
			return "failed";
		}
	}

	/** Her opening leads what the model is given; the conversation follows as the session holds it. */
	private async leadWithOpening(): Promise<void> {
		// A new reply sees new manuals without a prerequisite Reload or a file watcher. Unchanged
		// metadata keeps the same leading context; full manuals enter only through the read tool.
		const { text, changed } = await this.options.opening();
		if (!changed && this.contextReady) return;
		this.persistent.contextChanged();
		const opening = createInitialSystemMessage(text, this.tools.map(toToolDeclaration));
		// Older sessions keep Dock's retired step-limit instructions on disk, not in new model requests.
		const conversation = this.session
			.buildSessionContext()
			.messages.filter(
				(message) =>
					message.role !== "system" && !(message.role === "custom" && message.customType === DOCK_NOTE_TYPE),
			);
		this.agent.state.messages = opening === undefined ? conversation : [opening, ...conversation];
		this.contextReady = true;
	}
}
