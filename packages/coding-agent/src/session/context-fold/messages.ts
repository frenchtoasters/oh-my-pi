/**
 * Projection between omp agent messages and acp-kernel core messages.
 *
 * `toCoreMessages` flattens each AgentMessage into one or more CoreMessages keyed by
 * the session entry id that produced it. `fromCoreMessages` rebuilds the AgentMessage
 * list from the kernel's output, reusing the original objects so thinking signatures,
 * images, tool-call arguments, and error flags reach the provider unchanged.
 *
 * Adapted from billion-context-pi `src/messages.ts` (MIT, ranxianglei).
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { baseIdOf, type CoreMessage, isSummaryMessageId } from "acp-kernel";
import { bashExecutionToText, type CustomMessage, pythonExecutionToText } from "../messages";

/** customType of the messages that carry a kernel-rendered fold summary. */
export const CONTEXT_FOLD_SUMMARY_TYPE = "context-fold-summary";

type IdOf = (message: AgentMessage) => string | undefined;

export interface CoreProjection {
	cores: CoreMessage[];
	/** Original message for each base id in `cores`. */
	originals: Map<string, AgentMessage>;
}

function contentText(content: string | readonly (TextContent | ImageContent | { type: string })[]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push((block as TextContent).text);
		else if (block.type === "image") parts.push("[image]");
	}
	return parts.join("\n");
}

function toolCallText(call: ToolCall): string {
	return JSON.stringify(call.arguments ?? {});
}

function assistantCores(message: AssistantMessage, id: string, countTokens: (text: string) => number): CoreMessage[] {
	const thinking = message.content
		.filter(block => block.type === "thinking")
		.map(block => block.thinking)
		.join("\n");
	const thinkingField = thinking ? { thinkingTokens: countTokens(thinking) } : {};
	const text = message.content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
	const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
	if (calls.length === 0) {
		// A thinking-only turn has no visible text; the kernel cannot address it, but it
		// still projects so a fold over its neighbors can cover it.
		return [{ id, role: "assistant", contentType: "text", text, ...thinkingField }];
	}
	const cores: CoreMessage[] = [];
	if (text) cores.push({ id, role: "assistant", contentType: "text", text, ...thinkingField });
	calls.forEach((call, i) => {
		cores.push({
			id: cores.length === 0 && i === 0 ? id : `${id}#${call.id}`,
			role: "assistant",
			contentType: "tool-call",
			toolName: call.name,
			toolCallId: call.id,
			text: toolCallText(call),
			...(cores.length === 0 ? thinkingField : {}),
		});
	});
	return cores;
}

function messageCores(message: AgentMessage, id: string, countTokens: (text: string) => number): CoreMessage[] {
	switch (message.role) {
		case "user":
		case "developer":
			return [{ id, role: "user", contentType: "text", text: contentText(message.content) }];
		case "assistant":
			return assistantCores(message, id, countTokens);
		case "toolResult":
			return [
				{
					id,
					role: "tool",
					contentType: "tool-result",
					toolName: message.toolName,
					toolCallId: message.toolCallId,
					text: contentText(message.content),
				},
			];
		case "custom":
		case "hookMessage":
			return [{ id, role: "user", contentType: "text", text: contentText(message.content) }];
		case "bashExecution":
			return message.excludeFromContext
				? []
				: [{ id, role: "user", contentType: "text", text: bashExecutionToText(message) }];
		case "pythonExecution":
			return message.excludeFromContext
				? []
				: [{ id, role: "user", contentType: "text", text: pythonExecutionToText(message) }];
		case "branchSummary":
		case "compactionSummary":
			return [{ id, role: "user", contentType: "text", text: message.summary }];
		case "fileMention":
			return [
				{
					id,
					role: "user",
					contentType: "text",
					text: message.files.map(file => `${file.path}\n${file.content}`).join("\n\n"),
				},
			];
		default:
			return [];
	}
}

/**
 * Project `messages` to kernel cores. Returns undefined when any message has no
 * session entry id: the kernel needs stable ids for every message, and a partial
 * projection would let a fold silently drop the unidentified ones.
 */
export function toCoreMessages(
	messages: readonly AgentMessage[],
	idOf: IdOf,
	countTokens: (text: string) => number,
): CoreProjection | undefined {
	const cores: CoreMessage[] = [];
	const originals = new Map<string, AgentMessage>();
	for (const message of messages) {
		const id = idOf(message);
		if (id === undefined || originals.has(id)) return undefined;
		originals.set(id, message);
		cores.push(...messageCores(message, id, countTokens));
	}
	return { cores, originals };
}

function summaryMessage(core: CoreMessage, timestamp: number): CustomMessage {
	return {
		role: "custom",
		customType: CONTEXT_FOLD_SUMMARY_TYPE,
		content: core.text ?? "",
		display: false,
		attribution: "agent",
		timestamp,
	};
}

/**
 * Apply the kernel's rendered text to `message`. When the kernel only added a ref-tag
 * prefix, the prefix is prepended and every original block is kept. When the kernel
 * changed the body (emergency truncation), the text blocks are replaced.
 */
function applyKernelText(message: AgentMessage, projected: string, rendered: string): AgentMessage {
	const prefix = rendered.endsWith(projected) ? rendered.slice(0, rendered.length - projected.length) : undefined;
	switch (message.role) {
		case "user":
		case "developer":
		case "custom":
		case "hookMessage": {
			if (typeof message.content === "string") {
				return { ...message, content: prefix !== undefined ? prefix + message.content : rendered };
			}
			if (prefix !== undefined) return { ...message, content: [{ type: "text", text: prefix }, ...message.content] };
			const images = message.content.filter(block => block.type === "image");
			return { ...message, content: [{ type: "text", text: rendered }, ...images] };
		}
		case "toolResult": {
			if (prefix !== undefined) return message;
			const images = message.content.filter(block => block.type === "image");
			return { ...message, content: [{ type: "text", text: rendered }, ...images] };
		}
		case "assistant": {
			// Thinking blocks must stay first for Anthropic, so the tag goes into the first text block.
			const firstText = message.content.findIndex(block => block.type === "text");
			if (firstText < 0 || prefix === undefined) return message;
			const content = message.content.slice();
			const block = content[firstText] as TextContent;
			content[firstText] = { ...block, text: prefix + block.text };
			return { ...message, content };
		}
		default:
			// Execution, summary, and file-mention messages render through convertToLlm templates;
			// they keep their refs (foldable by range) but carry no visible tag.
			return message;
	}
}

/**
 * Rebuild AgentMessages from kernel output. Messages the kernel dropped (folded) are
 * omitted; an assistant message keeps only the tool calls whose cores survived; each
 * `acp_summary_*` core becomes a hidden custom message carrying the kernel's text.
 * Text changes only where the kernel rendered different text (ref tags, emergency
 * truncation); everything else is the original object.
 */
export function fromCoreMessages(coreOut: readonly CoreMessage[], projection: CoreProjection): AgentMessage[] {
	const projectedText = new Map(projection.cores.map(core => [core.id, core.text ?? ""]));
	const survivingCalls = new Map<string, Set<string>>();
	const renderedText = new Map<string, string>();
	for (const core of coreOut) {
		if (isSummaryMessageId(core.id)) continue;
		const base = baseIdOf(core.id);
		if (core.contentType === "tool-call" && core.toolCallId) {
			const calls = survivingCalls.get(base) ?? new Set<string>();
			calls.add(core.toolCallId);
			survivingCalls.set(base, calls);
		} else if (core.id === base && core.text !== undefined && core.text !== projectedText.get(base)) {
			renderedText.set(base, core.text);
		}
	}

	const out: AgentMessage[] = [];
	const emitted = new Set<string>();
	for (const core of coreOut) {
		if (isSummaryMessageId(core.id)) {
			out.push(summaryMessage(core, out.at(-1)?.timestamp ?? 0));
			continue;
		}
		const base = baseIdOf(core.id);
		if (emitted.has(base)) continue;
		const original = projection.originals.get(base);
		if (!original) continue;
		emitted.add(base);

		let message = original;
		const calls = survivingCalls.get(base);
		if (message.role === "assistant") {
			const allCalls = message.content.filter(block => block.type === "toolCall").length;
			if ((calls?.size ?? 0) < allCalls) {
				message = {
					...message,
					content: message.content.filter(block => block.type !== "toolCall" || calls?.has(block.id)),
				};
			}
		}
		const rendered = renderedText.get(base);
		if (rendered !== undefined) message = applyKernelText(message, projectedText.get(base) ?? "", rendered);
		out.push(message);
	}
	return out;
}
