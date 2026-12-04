import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { type Context, getBundledModel, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CONTEXT_FOLD_STATE_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-fold/fold";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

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
		tempDir.removeSync();
	});

	async function createSession(
		contextFold: boolean,
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path()),
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const calls: ProviderCall[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			sessionId: sessionManager.getSessionId(),
			convertToLlm,
			streamFn: (_model, context, options) => {
				calls.push({ context: structuredClone(context), options });
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage(`reply ${calls.length}`) });
				});
				return stream;
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), `auth-${Date.now()}-${Math.random()}.db`));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "contextFold.enabled": contextFold }),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		});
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

	it("tags user and assistant text with refs and keeps the session id on every request", async () => {
		const { session, calls } = await createSession(true);
		await session.prompt("first question");
		await session.prompt("second question");

		expect(calls).toHaveLength(2);
		const texts = calls[1].context.messages.map(firstText);
		expect(texts).toHaveLength(3);
		for (const text of texts) expect(text).toMatch(REF_TAG);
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
});
