/**
 * Context-fold tools: the model's interface to the acp-kernel fold state.
 *
 * compress folds message ranges into summaries the model writes; decompress returns a
 * folded block's original content; search_context finds folded content by keyword;
 * acp_status lists context usage and compressible ranges. Tool names, descriptions,
 * and parameter schemas come from the vendored kernel so they track upstream.
 */
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { type TSchema, Type } from "@sinclair/typebox";
import {
	ACP_STATUS_TOOL,
	blockDocs,
	buildStatusReport,
	COMPRESS_TOOL,
	collectBlockContent,
	DECOMPRESS_TOOL,
	parseBlockIdArg,
	parseCompressArgs,
	SEARCH_CONTEXT_TOOL,
	searchBlocks,
} from "acp-kernel";
import type { ContextFold } from "../session/context-fold/fold";
import type { ToolSession } from ".";

const countTokens = (text: string): number => Math.ceil(text.length / 4);

/** Kernel JSON Schemas are plain objects; TypeBox Unsafe passes them through unchanged. */
function kernelSchema(schema: object): TSchema {
	return Type.Unsafe(schema as Record<string, unknown>);
}

function text(value: string): AgentToolResult {
	return { content: [{ type: "text", text: value }], details: {} };
}

abstract class ContextFoldTool<TParams> implements AgentTool<TSchema> {
	abstract readonly name: string;
	abstract readonly description: string;
	abstract readonly parameters: TSchema;
	abstract readonly label: string;
	readonly loadMode = "essential";

	constructor(protected readonly session: ToolSession) {}

	protected fold(): ContextFold {
		const fold = this.session.getContextFold?.();
		if (!fold) throw new Error("Context folding is not enabled for this session (contextFold.enabled).");
		return fold;
	}

	abstract run(params: TParams, toolCallId: string): AgentToolResult;

	async execute(toolCallId: string, params: unknown): Promise<AgentToolResult> {
		return this.run(params as TParams, toolCallId);
	}
}

export class CompressTool extends ContextFoldTool<unknown> {
	readonly name = COMPRESS_TOOL.name;
	readonly label = "Compress";
	readonly description = COMPRESS_TOOL.description;
	readonly parameters = kernelSchema(COMPRESS_TOOL.input_schema);

	run(params: unknown, toolCallId: string): AgentToolResult {
		const fold = this.fold();
		const projection = fold.lastProjection;
		if (!projection) throw new Error("No context has been sent yet, so there is nothing to compress.");
		const parsed = parseCompressArgs(params, { callId: toolCallId });
		if (parsed.ranges.length === 0) {
			throw new Error(`compress: no valid ranges (${parsed.diagnostics.kind}). ${COMPRESS_TOOL.description}`);
		}
		const applied = fold.core.applyCompression({
			ranges: parsed.ranges,
			messages: projection.cores,
			state: fold.state,
			config: fold.config,
		});
		const { blocksCreated, tokensCompressed, errors, warnings, notes } = applied.result;
		if (blocksCreated === 0 && errors.length > 0) throw new Error(errors.join("\n"));
		fold.setState(applied.state);
		const lines = [`Compressed ${blocksCreated} range(s), about ${tokensCompressed} tokens.`];
		for (const line of [...errors, ...warnings, ...(notes ?? [])]) lines.push(line);
		return text(lines.join("\n"));
	}
}

interface DecompressParams {
	blockId: string;
	full?: boolean;
}

export class DecompressTool extends ContextFoldTool<DecompressParams> {
	readonly name = DECOMPRESS_TOOL.name;
	readonly label = "Decompress";
	readonly description = DECOMPRESS_TOOL.description;
	readonly parameters = kernelSchema({
		...DECOMPRESS_TOOL.input_schema,
		// toFile writes outside the session; omp reads files with its own tools instead.
		properties: {
			blockId: DECOMPRESS_TOOL.input_schema.properties.blockId,
			full: DECOMPRESS_TOOL.input_schema.properties.full,
		},
	});

	run(params: DecompressParams): AgentToolResult {
		const fold = this.fold();
		const blockId = parseBlockIdArg(String(params.blockId ?? ""));
		const block = blockId ? fold.state.blocks.find(b => b.blockId === blockId) : undefined;
		if (!block) {
			const active = fold.state.blocks.filter(b => b.active).map(b => b.blockId);
			throw new Error(`Block ${params.blockId} not found. Active blocks: ${active.join(", ") || "(none)"}.`);
		}
		const cores = fold.lastProjection?.cores ?? [];
		const { text: content, count } = collectBlockContent(fold.state, block, cores, { full: params.full === true });
		if (count === 0) throw new Error(`Block ${block.blockId} covers no messages in the current branch.`);
		return text(content);
	}
}

interface SearchParams {
	query: string;
	limit?: number;
}

export class SearchContextTool extends ContextFoldTool<SearchParams> {
	readonly name = SEARCH_CONTEXT_TOOL.name;
	readonly label = "Search Context";
	readonly description = SEARCH_CONTEXT_TOOL.description;
	readonly parameters = kernelSchema(SEARCH_CONTEXT_TOOL.input_schema);

	run(params: SearchParams): AgentToolResult {
		const results = searchBlocks(blockDocs(this.fold().state), String(params.query ?? ""), {
			limit: params.limit ?? 5,
		});
		if (results.length === 0) return text("No compressed blocks match.");
		return text(results.map(r => `${r.ref} (score ${r.score.toFixed(2)}) ${r.title}\n  ${r.preview}`).join("\n"));
	}
}

interface StatusParams {
	scope?: "compressed" | "uncompressed";
	view?: "ranges" | "messages";
	tool?: string;
	sort?: "size" | "time" | "tool" | "age";
	limit?: number;
}

export class AcpStatusTool extends ContextFoldTool<StatusParams> {
	readonly name = ACP_STATUS_TOOL.name;
	readonly label = "Context Status";
	readonly description = ACP_STATUS_TOOL.description;
	readonly parameters = kernelSchema(ACP_STATUS_TOOL.input_schema);

	run(params: StatusParams): AgentToolResult {
		const fold = this.fold();
		const cores = fold.lastProjection?.cores ?? [];
		const usage = fold.core.status(fold.state, fold.tokenCount, fold.config);
		const header = `Context: ${usage.tokenCount} of ${usage.modelContextLimit} tokens (${Math.round(usage.contextUsage * 100)}%), ${usage.activeBlocks} active block(s).`;
		const report = buildStatusReport(fold.state, cores, countTokens, {
			scope: params.scope,
			view: params.view,
			tool: params.tool,
			sort: params.sort,
			limit: params.limit,
			config: fold.config,
			originalMessages: cores,
		});
		return text(`${header}\n\n${report}`);
	}
}

/** Names of the fold tools, in the order they are added to the default tool list. */
export const CONTEXT_FOLD_TOOL_NAMES = [
	COMPRESS_TOOL.name,
	DECOMPRESS_TOOL.name,
	SEARCH_CONTEXT_TOOL.name,
	ACP_STATUS_TOOL.name,
] as const;

function createIfEnabled<T>(session: ToolSession, make: (session: ToolSession) => T): T | null {
	return session.settings.get("contextFold.enabled") ? make(session) : null;
}

export const contextFoldToolFactories = {
	[COMPRESS_TOOL.name]: (s: ToolSession) => createIfEnabled(s, x => new CompressTool(x)),
	[DECOMPRESS_TOOL.name]: (s: ToolSession) => createIfEnabled(s, x => new DecompressTool(x)),
	[SEARCH_CONTEXT_TOOL.name]: (s: ToolSession) => createIfEnabled(s, x => new SearchContextTool(x)),
	[ACP_STATUS_TOOL.name]: (s: ToolSession) => createIfEnabled(s, x => new AcpStatusTool(x)),
};
