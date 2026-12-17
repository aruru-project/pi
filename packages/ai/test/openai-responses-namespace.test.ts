import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { convertResponsesMessages, processResponsesStream } from "../src/api/openai-responses-shared.ts";
import type { Api, AssistantMessage, Model, ToolCall } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-5.4",
	name: "GPT-5.4",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

function createOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

async function* createFunctionCallEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: {
			type: "function_call",
			id: "fc_test",
			call_id: "call_test",
			name: "lookup",
			arguments: "",
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 1,
		output_index: 0,
		item: {
			type: "function_call",
			id: "fc_test",
			call_id: "call_test",
			name: "lookup",
			arguments: '{"value":"hello"}',
			namespace: "dynamic_tools",
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_test", status: "completed" },
	} as ResponseStreamEvent;
}

async function* createCustomToolCallEvents(): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: {
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "query",
			input: "",
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.output_item.done",
		sequence_number: 1,
		output_index: 0,
		item: {
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "query",
			input: "hello",
			namespace: "dynamic_tools",
		},
	} as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 2,
		response: { id: "resp_test", status: "completed" },
	} as ResponseStreamEvent;
}

function getToolCall(output: AssistantMessage): ToolCall {
	const block = output.content[0];
	if (!block || block.type !== "toolCall") throw new Error("Expected toolCall block");
	return block;
}

describe("OpenAI Responses terminal messages", () => {
	it("omits an absent error message", async () => {
		const output = createOutput();
		await processResponsesStream(createFunctionCallEvents(), output, new AssistantMessageEventStream(), model);

		expect(output).not.toHaveProperty("errorMessage");
	});
});

describe("OpenAI Responses agent mail", () => {
	it("delivers native mail on direct Codex and keeps attributed text for subscription sharing", () => {
		const direct: Model<"openai-codex-responses"> = {
			...model,
			provider: "openai-codex",
			api: "openai-codex-responses",
			id: "gpt-6.3-astra",
			baseUrl: "https://chatgpt.com/backend-api",
		};
		const text = "Report from reviewer: OK";
		const context = normalizeContext({
			messages: [
				{ role: "user", origin: { type: "agent", author: "a", recipient: "b" }, content: text, timestamp: 1 },
				{ role: "user", content: text, timestamp: 2 },
			],
		});
		const content = [{ type: "input_text", text }];
		expect(convertResponsesMessages(direct, context, new Set())).toEqual([
			{ type: "agent_message", author: "/root/a", recipient: "/root/b", content },
			{ role: "user", content },
		]);
		const relay = { ...direct, baseUrl: "https://relay.invalid/backend-api" };
		expect(convertResponsesMessages(relay, context, new Set())).toEqual([
			{ role: "user", content },
			{ role: "user", content },
		]);
		expect(convertResponsesMessages({ ...direct, provider: "openai-sub" }, context, new Set())).toEqual([
			{ role: "user", content },
			{ role: "user", content },
		]);
	});
});

describe("OpenAI Responses tool-call namespaces", () => {
	it("replays clock calls and results as functions alongside an unrelated grammar tool named sleep", () => {
		const reply = createOutput();
		reply.content.push(
			{ type: "toolCall", id: "one|fc_one", name: "sleep", namespace: "clock", arguments: { duration_ms: 5 } },
			{ type: "toolCall", id: "two|ctc_two", name: "sleep", arguments: { input: "other" } },
		);
		const replayed = convertResponsesMessages(model, normalizeContext({ messages: [reply] }), new Set(["openai"]), {
			grammarToolInputProperties: new Map([["sleep", "input"]]),
		});
		expect(replayed).toMatchObject([
			{ type: "function_call", call_id: "one", namespace: "clock", name: "sleep" },
			{ type: "custom_tool_call", call_id: "two", input: "other" },
			{ type: "function_call_output", call_id: "one" },
			{ type: "custom_tool_call_output", call_id: "two" },
		]);
	});

	it("round-trips a function namespace received only on output_item.done", async () => {
		const output = createOutput();
		await processResponsesStream(createFunctionCallEvents(), output, new AssistantMessageEventStream(), model);

		const toolCall = getToolCall(output);
		expect(toolCall).toMatchObject({
			id: "call_test|fc_test",
			name: "lookup",
			arguments: { value: "hello" },
			namespace: "dynamic_tools",
		});

		const replayed = convertResponsesMessages(
			model,
			normalizeContext({ messages: [output] }),
			new Set(["openai"]),
		).find((item) => item.type === "function_call");
		expect(replayed).toMatchObject({
			type: "function_call",
			id: "fc_test",
			call_id: "call_test",
			name: "lookup",
			arguments: '{"value":"hello"}',
			namespace: "dynamic_tools",
		});
	});

	it("round-trips a custom-tool namespace received only on output_item.done", async () => {
		const output = createOutput();
		const grammarToolInputProperties = new Map([["query", "input"]]);
		await processResponsesStream(createCustomToolCallEvents(), output, new AssistantMessageEventStream(), model, {
			grammarToolInputProperties,
		});

		const toolCall = getToolCall(output);
		expect(toolCall).toMatchObject({
			id: "call_test|ctc_test",
			name: "query",
			arguments: { input: "hello" },
			namespace: "dynamic_tools",
		});

		const replayed = convertResponsesMessages(model, normalizeContext({ messages: [output] }), new Set(["openai"]), {
			grammarToolInputProperties,
		}).find((item) => item.type === "custom_tool_call");
		expect(replayed).toMatchObject({
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "query",
			input: "hello",
			namespace: "dynamic_tools",
		});
	});

	it("drops namespaces when the target cannot replay their load items", () => {
		const output = createOutput();
		output.content.push(
			{
				type: "toolCall",
				id: "call_function|fc_test",
				name: "lookup",
				arguments: { value: "hello" },
				namespace: "dynamic_tools",
			},
			{
				type: "toolCall",
				id: "call_custom|ctc_test",
				name: "query",
				arguments: { input: "hello" },
				namespace: "dynamic_tools",
			},
		);
		const targetModels: Model<Api>[] = [
			{ ...model, id: "gpt-5.2", name: "GPT-5.2" },
			{ ...model, provider: "azure" },
			{
				...model,
				api: "openai-codex-responses",
				provider: "openai-codex",
				id: "gpt-5.3-codex-spark",
				name: "GPT-5.3 Codex Spark",
			},
		];

		for (const targetModel of targetModels) {
			const replayed = convertResponsesMessages(
				targetModel,
				normalizeContext({ messages: [output] }),
				new Set(["openai"]),
				{
					grammarToolInputProperties: new Map([["query", "input"]]),
				},
			);
			const functionCall = replayed.find((item) => item.type === "function_call");
			const customToolCall = replayed.find((item) => item.type === "custom_tool_call");
			expect(functionCall).toBeDefined();
			expect(functionCall).not.toHaveProperty("namespace");
			expect(customToolCall).toBeDefined();
			expect(customToolCall).not.toHaveProperty("namespace");
		}
	});

	it("does not add a namespace to ordinary function calls", () => {
		const output = createOutput();
		output.content.push({
			type: "toolCall",
			id: "call_test|fc_test",
			name: "lookup",
			arguments: { value: "hello" },
		});

		const replayed = convertResponsesMessages(
			model,
			normalizeContext({ messages: [output] }),
			new Set(["openai"]),
		).find((item) => item.type === "function_call");
		expect(replayed).toBeDefined();
		expect(replayed).not.toHaveProperty("namespace");
	});
});
