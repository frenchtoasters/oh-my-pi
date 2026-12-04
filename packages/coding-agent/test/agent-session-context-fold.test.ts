import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CONTEXT_FOLD_STATE_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-fold/fold";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { CompressTool, DecompressTool } from "@oh-my-pi/pi-coding-agent/tools/context-fold";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/** Scripted model output for one provider call; receives the context the provider saw. */
type Responder = (context: Context, call: number) => AssistantMessage;

interface ProviderCall {
	context: Context;
	options: SimpleStreamOptions | undefined;
}

const REF_TAG = /^<acp [^>]*>m\d+<\/acp>\n/;

/** All text a message sends, joined the way the provider sees it. */
function firstText(message: Context["messages"][number]): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(b => (b.type === "text" ? b.text : "")).join("");
}

describe("AgentSession context folding", () => {
	let tempDir: TempDir;
	const cleanup: Array<() => Promise<void> | void> = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-context-fold-");
	});

	afterEach(async () => {
		for (const fn of cleanup.splice(0).reverse()) await fn();
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	async function createSession(
		contextFold: boolean,
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path()),
		respond: Responder = (_context, call) => createAssistantMessage(`reply ${call}`),
	) {
		const model = ai.getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const calls: ProviderCall[] = [];
		const tools: AgentTool[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools },
			sessionId: sessionManager.getSessionId(),
			convertToLlm,
			streamFn: (_model, context, options) => {
				// Tools hold class instances, so snapshot only what the provider receives as data.
				calls.push({ context: { ...context, messages: structuredClone(context.messages) }, options });
				const message = respond(context, calls.length);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
				});
				return stream;
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), `auth-${Date.now()}-${Math.random()}.db`));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const settings = Settings.isolated({ "contextFold.enabled": contextFold });
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		});
		// The real fold tools, reading the session's fold state as the sdk wires them.
		const toolSession = { settings, getContextFold: () => session.contextFold } as unknown as ToolSession;
		tools.push(new CompressTool(toolSession), new DecompressTool(toolSession));
		cleanup.push(
			() => authStorage.close(),
			() => session.dispose(),
		);
		return { session, calls, sessionManager };
	}

	it("sends the context unchanged when the setting is off", async () => {
		const { session, calls } = await createSession(false);
		await session.prompt("first question");
		await session.prompt("second question");

		expect(session.contextFold).toBeUndefined();
		expect(calls).toHaveLength(2);
		expect(calls[1].context.messages.map(firstText)).toEqual(["first question", "reply 1", "second question"]);
	});

	it("tags user text with refs, leaves replies untagged, and keeps the session id on every request", async () => {
		const { session, calls } = await createSession(true);
		await session.prompt("first question");
		await session.prompt("second question");

		expect(calls).toHaveLength(2);
		const texts = calls[1].context.messages.map(firstText);
		expect(texts).toHaveLength(3);
		expect(texts[0]).toMatch(REF_TAG);
		expect(texts[1]).toBe("reply 1");
		expect(texts[2]).toMatch(REF_TAG);
		expect(texts.map(t => t.replace(REF_TAG, ""))).toEqual(["first question", "reply 1", "second question"]);
		// LiteLLM groups requests by this id; folding must not drop it.
		for (const call of calls) expect(call.options?.sessionId).toBe(session.sessionId);
	});

	it("persists fold state to the session and restores it after reload", async () => {
		const first = await createSession(true);
		await first.session.prompt("first question");
		await first.session.prompt("second question");
		const refsBefore = first.session.contextFold!.state.messageRefs.byRaw;
		const stateEntries = first.sessionManager
			.getBranch()
			.filter(e => e.type === "custom" && e.customType === CONTEXT_FOLD_STATE_TYPE);
		expect(stateEntries.length).toBeGreaterThan(0);
		await first.sessionManager.flush();

		const reopened = await SessionManager.open(first.sessionManager.getSessionFile()!, tempDir.path());
		const second = await createSession(true, reopened);
		expect(second.session.contextFold!.state.messageRefs.byRaw).toEqual(refsBefore);
	});

	it("does not append a state entry on a request that changes no refs or folds", async () => {
		const { session, sessionManager } = await createSession(true);
		await session.prompt("first question");
		const countEntries = () =>
			sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === CONTEXT_FOLD_STATE_TYPE).length;
		const before = countEntries();
		session.contextFold!.persist(sessionManager);
		expect(countEntries()).toBe(before);
	});

	it("reports an estimated context size before the provider has reported usage", async () => {
		const { session } = await createSession(true);
		// The scripted provider reports zero usage, so the kernel only sees the local estimate.
		await session.prompt(`a question ${"with some length ".repeat(200)}`);
		expect(session.contextFold!.tokenCount).toBeGreaterThan(500);
	});

	/** A model that answers with `reply N`, and on the call after the given prompt asks to fold. */
	function scriptedModel(onFoldCall: (context: Context) => AssistantMessage | undefined): Responder {
		return (context, call) => onFoldCall(context) ?? createAssistantMessage(`reply ${call} ${"detail ".repeat(400)}`);
	}

	function toolCallMessage(name: string, args: Record<string, unknown>, id: string): AssistantMessage {
		return {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id, name, arguments: args }],
			stopReason: "toolUse",
		};
	}

	function refOf(context: Context, needle: string): string {
		const message = context.messages.find(m => firstText(m).includes(needle));
		const match = message && /<acp [^>]*>(m\d+)<\/acp>/.exec(firstText(message));
		if (!match) throw new Error(`no ref for ${needle}`);
		return match[1];
	}

	function lastUserText(context: Context): string {
		const user = context.messages.findLast(m => m.role === "user");
		return user ? firstText(user) : "";
	}

	it("folds a range the model compresses and restores it when the model decompresses", async () => {
		let compressed = false;
		let decompressed = false;
		const respond = scriptedModel(context => {
			const prompt = lastUserText(context);
			if (prompt.includes("now fold") && !compressed) {
				compressed = true;
				const start = refOf(context, "alpha question");
				const end = refOf(context, "gamma question");
				return toolCallMessage(
					"compress",
					{ content: `${start}–${end} early work\nAlpha through gamma were answered; nothing pending.` },
					"call_fold",
				);
			}
			if (prompt.includes("show it again") && !decompressed) {
				decompressed = true;
				return toolCallMessage("decompress", { blockId: "b1" }, "call_unfold");
			}
			return undefined;
		});
		const { session, calls } = await createSession(true, undefined, respond);
		// The kernel keeps the most recent ~5K tokens unfoldable, so build enough history after the range.
		for (const q of ["alpha question", "beta question", "gamma question", "delta question", "epsilon question"]) {
			await session.prompt(q);
		}
		for (let i = 0; i < 8; i++) await session.prompt(`filler question ${i}`);
		await session.prompt("now fold");
		await session.prompt("next step");

		const afterFold = calls.at(-1)!.context;
		const sent = afterFold.messages.map(firstText);
		// The folded range is gone, except the session's first user message, which the kernel always keeps.
		expect(sent.some(t => t.includes("beta question"))).toBe(false);
		expect(sent.some(t => t.includes("reply 1 detail"))).toBe(false);
		expect(sent.some(t => t.includes("alpha question"))).toBe(true);
		expect(sent.some(t => t.includes("delta question"))).toBe(true);
		// While the compress call is in view, its arguments carry the summary, so the kernel renders no copy.
		const compressCall = afterFold.messages.find(
			m => m.role === "assistant" && m.content.some(b => b.type === "toolCall" && b.id === "call_fold"),
		);
		expect(JSON.stringify(compressCall)).toContain("Alpha through gamma were answered");
		// The folded view must still be a valid tool transcript.
		const callIds = afterFold.messages.flatMap(m =>
			m.role === "assistant" ? m.content.filter(b => b.type === "toolCall").map(b => b.id) : [],
		);
		const resultIds = afterFold.messages.flatMap(m => (m.role === "toolResult" ? [m.toolCallId] : []));
		expect(callIds.sort()).toEqual(resultIds.sort());
		expect(session.contextFold!.state.blocks.filter(b => b.active)).toHaveLength(1);

		await session.prompt("show it again");
		const decompressResult = calls
			.at(-1)!
			.context.messages.find(m => m.role === "toolResult" && m.toolCallId === "call_unfold");
		expect(decompressResult && firstText(decompressResult)).toContain("beta question");
	});

	it("skips threshold compaction when folding is on but still compacts on context overflow", async () => {
		// The summarizer is the only network call compaction makes; answer it locally.
		vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("Compacted summary"));
		const { session } = await createSession(true);
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		await session.prompt("first question");
		const model = session.model!;
		const compactions: string[] = [];
		const { promise: overflowDone, resolve } = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") compactions.push(event.reason);
			if (event.type === "auto_compaction_end") resolve();
		});
		const full: AssistantMessage = {
			...createAssistantMessage("big"),
			provider: model.provider,
			model: model.id,
			usage: { ...createAssistantMessage("").usage, input: model.contextWindow, totalTokens: model.contextWindow },
		};
		session.agent.emitExternalEvent({ type: "message_end", message: full });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [full] });
		await Bun.sleep(50);
		expect(compactions).toEqual([]);

		const overflow: AssistantMessage = {
			...full,
			stopReason: "error",
			errorMessage: "prompt is too long: 250000 tokens > 200000 maximum",
		};
		session.agent.emitExternalEvent({ type: "message_end", message: overflow });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [overflow] });
		await overflowDone;
		expect(compactions).toEqual(["overflow"]);
	});
});
