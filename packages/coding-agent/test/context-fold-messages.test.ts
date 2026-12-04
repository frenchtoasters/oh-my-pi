import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import {
	CONTEXT_FOLD_SUMMARY_TYPE,
	fromCoreMessages,
	toCoreMessages,
} from "@oh-my-pi/pi-coding-agent/session/context-fold/messages";
import { createCore, createInitialState, defaultConfig, type RenderStrategy } from "acp-kernel";

const countTokens = (text: string) => Math.ceil(text.length / 4);
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage,
		stopReason: "toolUse",
		timestamp: 2,
	};
}

function result(toolCallId: string, text: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError,
		timestamp: 3,
	};
}

/** A conversation that exercises every block type the mapping must carry through unchanged. */
function conversation(): AgentMessage[] {
	return [
		{
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			],
			timestamp: 1,
		},
		assistant([
			{ type: "thinking", thinking: "plan the reads", thinkingSignature: "sig-abc" },
			{ type: "text", text: "reading both" },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } },
			{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "b.ts", limit: 10 } },
		]),
		result("call_1", "contents of a".repeat(400)),
		result("call_2", "ENOENT", true),
		assistant([{ type: "text", text: "a.ts looks fine, b.ts is missing" }]),
		{ role: "user", content: "now fix it", timestamp: 4 },
		assistant([{ type: "toolCall", id: "call_3", name: "write", arguments: { path: "b.ts", content: "x" } }]),
		result("call_3", "wrote b.ts"),
		assistant([{ type: "text", text: "done" }]),
		{ role: "user", content: "thanks", timestamp: 5 },
	];
}

function idsFor(messages: AgentMessage[]): (m: AgentMessage) => string | undefined {
	const ids = new Map(messages.map((m, i) => [m, `e${i}`]));
	return m => ids.get(m);
}

function run(messages: AgentMessage[], renderTags: RenderStrategy, fold?: { start: number; end: number }) {
	const core = createCore({ countTokens });
	const config = defaultConfig(200_000, {
		compress: { minCompressRange: 0, maxSummaryLength: 20000, minSummaryLength: 1 },
	});
	const projection = toCoreMessages(messages, idsFor(messages), countTokens);
	if (!projection) throw new Error("projection failed");
	let state = createInitialState();
	let turn = core.processTurn({ messages: projection.cores, state, config, tokenCount: 1000, renderTags });
	state = turn.state;
	if (fold) {
		const ref = (index: number) => state.messageRefs.byRaw[`e${index}`];
		const applied = core.applyCompression({
			ranges: [
				{ startRef: ref(fold.start), endRef: ref(fold.end), summary: "Read a.ts and b.ts; b.ts was missing." },
			],
			messages: projection.cores,
			state,
			config,
		});
		if (applied.result.blocksCreated !== 1 || applied.result.errors.length > 0) {
			throw new Error(`fold failed: ${JSON.stringify(applied.result)}`);
		}
		turn = core.processTurn({
			messages: projection.cores,
			state: applied.state,
			config,
			tokenCount: 1000,
			renderTags,
		});
	}
	return fromCoreMessages(turn.messages, projection);
}

function toolCallIds(messages: AgentMessage[]): string[] {
	return messages.flatMap(m =>
		m.role === "assistant" ? m.content.filter(b => b.type === "toolCall").map(b => b.id) : [],
	);
}

function toolResultIds(messages: AgentMessage[]): string[] {
	return messages.flatMap(m => (m.role === "toolResult" ? [m.toolCallId] : []));
}

describe("context-fold message mapping", () => {
	it("round-trips every message object unchanged when nothing is folded and no tags render", () => {
		const messages = conversation();
		const out = run(messages, "none");
		expect(out).toHaveLength(messages.length);
		for (const [i, m] of out.entries()) expect(m).toBe(messages[i]);
	});

	it("adds ref tags to user and assistant text without touching images, thinking, or tool arguments", () => {
		const messages = conversation();
		const out = run(messages, "text-only");
		expect(out).toHaveLength(messages.length);

		const firstUser = out[0];
		if (firstUser.role !== "user" || typeof firstUser.content === "string") throw new Error("shape");
		expect(firstUser.content[0]).toMatchObject({ type: "text" });
		expect((firstUser.content[0] as { text: string }).text).toMatch(/^<acp [^>]*>m\d+<\/acp>\n$/);
		const originalContent = (messages[0] as { content: unknown[] }).content;
		expect(firstUser.content.slice(1) as unknown[]).toEqual(originalContent);

		const toolTurn = out[1] as AssistantMessage;
		const original = messages[1] as AssistantMessage;
		expect(toolTurn.content[0]).toBe(original.content[0]);
		expect(toolTurn.content.filter(b => b.type === "toolCall")).toEqual(
			original.content.filter(b => b.type === "toolCall"),
		);
		const text = toolTurn.content.find(b => b.type === "text") as { text: string };
		expect(text.text).toMatch(/^<acp [^>]*>m\d+<\/acp>\nreading both$/);

		expect(out[2]).toBe(messages[2]);
		expect(out[3]).toBe(messages[3]);
		expect((out[3] as ToolResultMessage).isError).toBe(true);
	});

	it("replaces a folded range with one summary and leaves no unpaired tool calls or results", () => {
		const messages = conversation();
		const out = run(messages, "text-only", { start: 1, end: 4 });

		const summaries = out.filter(m => m.role === "custom" && m.customType === CONTEXT_FOLD_SUMMARY_TYPE);
		expect(summaries).toHaveLength(1);
		expect((summaries[0] as { content: string }).content).toContain("b.ts was missing");

		expect(toolCallIds(out)).not.toContain("call_1");
		expect(toolResultIds(out)).not.toContain("call_1");
		expect(toolCallIds(out).sort()).toEqual(toolResultIds(out).sort());

		const summaryIndex = out.indexOf(summaries[0]);
		const laterUser = out.findIndex(m => m.role === "user" && JSON.stringify(m.content).includes("now fix it"));
		expect(summaryIndex).toBeGreaterThan(0);
		expect(summaryIndex).toBeLessThan(laterUser);
	});

	it("refuses to project when a message has no session entry id", () => {
		const messages = conversation();
		const idOf = idsFor(messages.slice(1));
		expect(toCoreMessages(messages, idOf, countTokens)).toBeUndefined();
	});

	it("keeps only the tool calls whose cores survive when the kernel drops one call of a parallel pair", () => {
		// The kernel expands folds to whole tool exchanges today; this pins the rebuild contract
		// if a future kernel version drops a single call core and its result.
		const messages = conversation();
		const projection = toCoreMessages(messages, idsFor(messages), countTokens);
		if (!projection) throw new Error("projection failed");
		const kept = projection.cores.filter(c => c.id !== "e1#call_1" && c.id !== "e2");
		const out = fromCoreMessages(kept, projection);
		expect(toolCallIds(out)).not.toContain("call_1");
		expect(toolCallIds(out)).toContain("call_2");
		expect(toolCallIds(out).sort()).toEqual(toolResultIds(out).sort());
	});
});
