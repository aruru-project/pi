// A session preference, a rolling per-run budget and a request-local Codex tool namespace.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type {
	Agent,
	AgentContext,
	AgentMessage,
	AgentTool,
	AgentToolUpdateCallback,
} from "@earendil-works/pi-agent-core";
import { type Api, getCodexCapabilities, type Model, type SystemMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { requestRouteChecks, runtimeStreamFunctions } from "./session-agent.ts";
import type { SessionManager } from "./session-manager.ts";

export interface PersistentStatus {
	enabled: boolean;
	overridesThinking: boolean;
	/** End of the current rolling budget, not a hard execution limit. */
	deadline?: string;
	waitingUntil?: string;
}

type Selection = Pick<Model<Api>, "provider" | "id" | "api" | "baseUrl" | "extensionStream" | "codexInputs">;

/** The picker and the session both use the inputs resolved for this route. */
export function getPersistentCapability(model: Selection | undefined): { overridesThinking: boolean } | undefined {
	return getCodexCapabilities(model)?.persistent;
}

const STATE = "pi.persistent";
const HOUR = 3_600_000;
const BUDGET = 24 * HOUR;
const REFRESH = 12 * HOUR;
const SLEEP = Type.Object(
	{ duration_ms: Type.Integer({ minimum: 1, maximum: 12 * HOUR }) },
	{ additionalProperties: false },
);

const instructions = `<persistent_mode>
Be extremely persistent in pursuing the user's goal. Seek out useful follow-up work, challenge assumptions, try alternatives when blocked, and improve and verify the result end to end. Keep track of all outstanding requests. Respond promptly to new input and honor changes of direction, pauses and cancellation.
Follow long-running operations through completion and investigate failures. Keep routine progress updates in the current conversation. Follow your role's reporting rules for messages to others. A final answer ends this turn. If waiting on an external event is the only useful next step, say what you are waiting for and use clock.sleep between proportionate checks. Do not create automations to keep this turn alive.
The 24-hour budget refreshes every 12 hours while work continues. Do not rush as a deadline approaches or fill time with unrelated tasks. Respect the user's time limits, stopping conditions, permissions, costs and approval requirements. Ask when a decision or approval is needed rather than sleeping for it.
</persistent_mode>`;
const budgetInstructions = `<developer_instructions>Use the available time to deliver the best result you can. Before ending, ask what you would do if the user replied “keep going.” If that would meaningfully improve, complete, or verify the requested outcome within scope, do it now and reassess. Use clock.curr_time to check UTC after long periods of thinking.</developer_instructions>`;

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Import can copy the whole log, including its header ID. Bind the switch to
// the selected file too, without putting its absolute path in the record.
function sessionFileKey(session: SessionManager): string | undefined {
	const file = session.getSessionFile();
	return file && createHash("sha256").update(resolve(file)).digest("hex");
}

function utc(time: number): string {
	return `${new Date(time).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function result(text: string) {
	return { content: [{ type: "text" as const, text }], details: {} };
}

/** Both session modes install this after their own model selection and context preparation. */
export class PersistentSession {
	onChange?: () => void;
	/** Input not held by the agent itself, e.g. a Worker mailbox. */
	hasPendingInput?: () => boolean;
	private readonly agent: Agent;
	private readonly session: SessionManager;
	private readonly model: () => Selection | undefined;
	private readonly cancelWarm?: () => void;
	private readonly legacy: boolean;
	private available: boolean;
	private active?: PersistentWindow;
	private waiting?: { until: number; interrupt: () => void };

	constructor(agent: Agent, session: SessionManager, model: () => Selection | undefined, cancelWarm?: () => void) {
		this.agent = agent;
		this.session = session;
		this.model = () => {
			const selected = model();
			return selected && this.streamModel(selected);
		};
		this.available = !!getPersistentCapability(this.model());
		this.cancelWarm = cancelWarm;
		// Like a session name, the preference belongs to this session, not the selected tree leaf.
		const entries = session.getEntries();
		this.legacy = entries.some((entry) => entry.type === "custom" && entry.customType === "dock-codex-persistent-v1");
		const saved = entries.findLast((entry) => entry.type === "custom" && entry.customType === STATE);
		if (
			saved?.type === "custom" &&
			record(saved.data) &&
			saved.data.sessionId === session.getSessionId() &&
			saved.data.fileKey === sessionFileKey(session) &&
			saved.data.enabled === true
		) {
			this.active = this.openWindow();
			// The resident assistant makes its initial selection after construction.
			if (model()) this.modelChanged();
		}
		const onSteer = agent.onSteer;
		agent.onSteer = () => {
			this.wake();
			onSteer?.();
		};
		this.installRequests();
	}

	private streamModel<T extends Selection>(model: T): T {
		const runtime = runtimeStreamFunctions.get(this.agent.streamFunction);
		return runtime ? runtime.streamModel(model) : { ...model, extensionStream: true, codexInputs: undefined };
	}

	private installRequests(): void {
		const { agent } = this;
		const prepare = agent.prepareRequest;
		agent.prepareRequest = async (request, signal) => {
			const previous = await prepare?.(request, signal);
			const context = previous?.context ?? request.context;
			const selected = this.streamModel(previous?.model ?? request.model);
			const active = this.active;
			// Keep the namespace reserved even after turning it off. A late clock.sleep
			// must never run an unrelated extension called sleep.
			const toolNamespaces = new Map(context.toolNamespaces).set("clock", active?.tools ?? []);
			const update = { ...previous, model: selected, context: { ...context, toolNamespaces } };
			if (!active) return update;
			signal?.throwIfAborted();
			const assertRoute = (target: Selection) => {
				if (getPersistentCapability(target)) return;
				if (active === this.active) this.set(false);
				throw new Error("实际使用的模型通道不支持持续模式，已关闭。请检查模型设置。");
			};
			assertRoute(selected);
			// Don't replay historical configuration_update efforts or save the ordinary
			// preference as the provider effort actually used for this response.
			const requestModel = { ...selected, compat: { ...selected.compat, supportsMidConvoEffort: false } };
			let prepared = false;
			requestRouteChecks.set(requestModel, {
				checkRoute: assertRoute,
				checkPayload: () => {
					if (prepared) return;
					if (active === this.active) this.set(false);
					throw new Error("模型扩展没有应用持续模式设置，已关闭。请检查扩展或改用兼容的通道。");
				},
			});
			const transform = previous?.onPayload ?? agent.onPayload;
			return {
				...update,
				model: requestModel,
				onPayload: async (payload: unknown, model: Model<Api>) => {
					const transformed = await transform?.(payload, model);
					const body = transformed === undefined ? payload : transformed;
					signal?.throwIfAborted();
					// Keep the snapshot of this inference if the user changes their selection
					// while auth or a payload hook is awaiting. Only the next one switches.
					// Authentication or an extension can change the request after selection.
					assertRoute(model);
					const before = active.deadline;
					let rendered: ReturnType<PersistentWindow["request"]>;
					try {
						rendered = active.request(body, model);
						prepared = true;
					} catch (error) {
						if (active === this.active) this.set(false);
						throw error;
					}
					if (active === this.active && active.deadline !== before) this.onChange?.();
					return rendered;
				},
			};
		};
	}

	get status(): PersistentStatus | undefined {
		const capability = getPersistentCapability(this.model());
		if (!capability) return undefined;
		return {
			...capability,
			enabled: !!this.active,
			...(this.active?.deadline !== undefined ? { deadline: new Date(this.active.deadline).toISOString() } : {}),
			...(this.waiting ? { waitingUntil: new Date(this.waiting.until).toISOString() } : {}),
		};
	}

	set(enabled: boolean): void {
		if (enabled && !getPersistentCapability(this.model())) {
			throw new Error("当前模型不支持持续模式，请先切换到支持的模型。");
		}
		if (enabled === !!this.active) return;
		this.session.appendCustomEntry(
			STATE,
			{ sessionId: this.session.getSessionId(), fileKey: sessionFileKey(this.session), enabled },
			{ durable: true },
		);
		this.cancelWarm?.();
		this.active = enabled ? this.openWindow() : undefined;
		this.wake();
		this.waiting = undefined;
		this.onChange?.();
	}

	modelChanged(): void {
		const previous = this.available;
		this.available = !!getPersistentCapability(this.model());
		if (!this.available && this.active) this.set(false);
		else if (previous !== this.available) this.onChange?.();
	}

	wake(): void {
		this.waiting?.interrupt();
	}

	contextChanged(): void {
		this.active?.reset();
	}

	settled(): void {
		this.wake();
		if (!this.active || (this.active.deadline === undefined && !this.waiting)) return;
		this.waiting = undefined;
		this.active.deadline = undefined;
		this.onChange?.();
	}

	private openWindow(): PersistentWindow {
		const checkActive = () => {
			if (this.active !== active || !getPersistentCapability(this.model())) throw new Error("持续模式已关闭。");
		};
		const sleep: AgentTool<typeof SLEEP> = {
			name: "sleep",
			label: "等待",
			executionMode: "sequential",
			description: "Wait for duration_ms milliseconds or until new input arrives. Returns elapsed time.",
			parameters: SLEEP,
			execute: async (_id, args, signal, update) => {
				checkActive();
				return this.sleep(args.duration_ms, signal, update);
			},
		};
		const active = new PersistentWindow([
			{
				name: "curr_time",
				label: "查看 UTC 时间",
				description: "Read the current UTC time.",
				parameters: Type.Object({}, { additionalProperties: false }),
				async execute() {
					checkActive();
					return result(JSON.stringify({ current_time: utc(Date.now()) }));
				},
			},
			sleep,
		]);
		return active;
	}

	private async sleep(duration: number, signal?: AbortSignal, update?: AgentToolUpdateCallback) {
		signal?.throwIfAborted();
		const start = Date.now();
		const until = start + duration;
		const { promise, resolve } = Promise.withResolvers<string>();
		const interrupt = () => resolve("Sleep interrupted.");
		const timer = setTimeout(() => resolve("Sleep completed."), duration);
		signal?.addEventListener("abort", interrupt, { once: true });
		try {
			if (this.agent.hasSteeringMessages() || this.hasPendingInput?.()) interrupt();
			else {
				this.waiting = { until, interrupt };
				this.onChange?.();
				update?.(result(`等待至 ${utc(until)}。发消息可以提前唤醒。`));
			}
			const reason = await promise;
			signal?.throwIfAborted();
			const now = Date.now();
			return result(`${reason} Elapsed: ${now - start} ms. Now: ${utc(now)}`);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", interrupt);
			if (this.waiting?.interrupt === interrupt) {
				this.waiting = undefined;
				this.onChange?.();
			}
		}
	}

	/** A retired extension stored bare tools in the transcript. Match its declarations, not unrelated tools of the same name. */
	projectLegacy(messages: SystemMessage[]): SystemMessage[];
	projectLegacy(messages: AgentMessage[]): AgentMessage[];
	projectLegacy(messages: AgentMessage[]): AgentMessage[] {
		if (!this.legacy) return messages;
		const old = new Set<string>();
		return messages.map((message) => {
			if (message.role !== "system") return message;
			const toolsRemoved = message.toolsRemoved?.filter((tool) => !old.delete(tool.name));
			const toolsAdded = message.toolsAdded?.filter((tool) => {
				if (
					(tool.name === "curr_time" && tool.description === "Read the current UTC time.") ||
					(tool.name === "sleep" &&
						tool.description ===
							"Wait for duration_ms milliseconds. New input interrupts the wait. Returns elapsed time.")
				) {
					old.add(tool.name);
					return false;
				}
				old.delete(tool.name);
				return true;
			});
			return { ...message, toolsRemoved, toolsAdded } satisfies SystemMessage;
		});
	}
}

/** One enablement. Only the switch survives a restart, never an unfinished wait or an old budget. */
class PersistentWindow {
	readonly tools: NonNullable<AgentContext["tools"]>;
	deadline?: number;
	private notes = new Map<number, string>();
	private lastInput = -1;
	private lastReminder?: number;

	constructor(tools: NonNullable<AgentContext["tools"]>) {
		this.tools = tools;
	}

	/** A new context needs all guidance, but keeps the same run's budget. */
	reset(): void {
		this.notes.clear();
		this.lastInput = -1;
		this.lastReminder = undefined;
	}

	request(body: unknown, model: Model<Api>) {
		// An extension can rewrite the raw provider request. Don't silently fall back
		// to ordinary thinking, or give any provider tools ownership of our namespace.
		if (
			!record(body) ||
			body.model !== model.id ||
			!Array.isArray(body.input) ||
			body.input.length === 0 ||
			body.tool_choice === "none" ||
			body.stream === false ||
			body.input.some(
				(item: unknown) =>
					record(item) &&
					item.type === "configuration_update" &&
					record(item.reasoning) &&
					item.reasoning.effort !== undefined &&
					item.reasoning.effort !== "disabled",
			) ||
			(body.tools !== undefined && !Array.isArray(body.tools))
		) {
			throw new Error("模型请求已改变，持续模式已关闭。请检查模型和扩展设置。");
		}
		const tools: unknown[] = body.tools ?? [];
		const input: unknown[] = body.input;
		const reserved = (tool: unknown) => record(tool) && tool.type === "namespace" && tool.name === "clock";
		if (
			tools.some(reserved) ||
			input.some(
				(item) =>
					record(item) &&
					item.type === "additional_tools" &&
					Array.isArray(item.tools) &&
					item.tools.some(reserved),
			)
		) {
			throw new Error("扩展声明了同名的 clock 工具组，持续模式已关闭。请停用冲突的扩展再试。");
		}
		const clock = {
			type: "namespace",
			name: "clock",
			description: "Tools for reading and waiting on time.",
			tools: this.tools.map(({ name, description, parameters }) => ({
				type: "function",
				name,
				description,
				parameters,
				strict: false,
			})),
		};
		return {
			...body,
			reasoning: { effort: "disabled" },
			tools: [...tools, clock],
			input: this.render(input, Date.now()),
		};
	}

	private render(input: unknown[], now: number): unknown[] {
		const fresh = this.deadline === undefined;
		const renew = this.deadline !== undefined && now >= this.deadline - BUDGET + REFRESH;
		if (this.deadline === undefined || renew) this.deadline = now + BUDGET;
		if (input.length < this.lastInput || ((fresh || renew) && input.length === this.lastInput)) this.reset();
		const first = this.notes.size === 0;
		const parts: string[] = [];
		if (first) parts.push(instructions);
		if (first || fresh) parts.push(budgetInstructions);
		if (first || fresh || renew) {
			parts.push(
				`The task deadline is ${utc(this.deadline)}.${first ? "" : " This replaces the previous task deadline."}`,
			);
		}
		// Reuse observations on retries and replays. Changing an earlier UTC timestamp
		// would break the exact prefix needed by previous_response_id on the WebSocket.
		if (first || fresh || renew || (input.length > this.lastInput && now - (this.lastReminder ?? 0) >= 1000)) {
			parts.push(`<current_time_reminder>It is ${utc(now)}.</current_time_reminder>`);
			this.lastReminder = now;
		}
		if (parts.length) this.notes.set(input.length, parts.join("\n\n"));
		this.lastInput = input.length;
		const projected: unknown[] = [];
		let next = 0;
		for (const [index, text] of this.notes) {
			while (next < index) projected.push(input[next++]);
			projected.push({ role: "developer", content: [{ type: "input_text", text }] });
		}
		while (next < input.length) projected.push(input[next++]);
		return projected;
	}
}
