import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { deobfuscateSessionContext, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import {
	getMessageEntryId,
	type SessionEntry,
	SessionManager,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

/** The entry that projects to each context message, in the order buildSessionContext emits them. */
function expectedEntryIds(session: SessionManager): string[] {
	const branch = session.getBranch();
	const compactionIdx = branch.findLastIndex(e => e.type === "compaction");
	const projects = (e: SessionEntry) =>
		e.type === "message" || e.type === "custom_message" || (e.type === "branch_summary" && !!e.summary);
	if (compactionIdx < 0) return branch.filter(projects).map(e => e.id);
	const compaction = branch[compactionIdx];
	if (compaction.type !== "compaction") throw new Error("unreachable");
	const keptIdx = branch.findIndex(e => e.id === compaction.firstKeptEntryId);
	return [
		compaction.id,
		...branch
			.slice(keptIdx, compactionIdx)
			.filter(projects)
			.map(e => e.id),
		...branch
			.slice(compactionIdx + 1)
			.filter(projects)
			.map(e => e.id),
	];
}

function contextIds(messages: AgentMessage[]): (string | undefined)[] {
	return messages.map(getMessageEntryId);
}

describe("SessionManager message entry ids", () => {
	it("resolves a live message to its entry id as soon as it is appended", () => {
		const session = SessionManager.inMemory();
		const user: AgentMessage = { role: "user", content: "hi", timestamp: 1 };
		const id = session.appendMessage(user);
		expect(getMessageEntryId(user)).toBe(id);
	});

	it("maps every context message to the entry that produced it, including synthesized ones", () => {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "one", timestamp: 1 });
		const firstAssistant = session.appendMessage(makeAssistantMessage());
		session.appendCustomMessageEntry("note", "injected", false);
		session.appendMessage({ role: "user", content: "two", timestamp: 2 });
		session.appendMessage(makeAssistantMessage());
		session.branchWithSummary(firstAssistant, "abandoned path summary");
		session.appendMessage({ role: "user", content: "three", timestamp: 3 });
		session.appendMessage(makeAssistantMessage());

		const { messages } = session.buildSessionContext();
		expect(messages.map(m => m.role)).toEqual(["user", "assistant", "branchSummary", "user", "assistant"]);
		expect(contextIds(messages)).toEqual(expectedEntryIds(session));
	});

	it("maps the compaction summary to the compaction entry and kept messages to their own entries", () => {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "old", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: 2 });
		session.appendMessage(makeAssistantMessage());
		const compactionId = session.appendCompaction("summary", undefined, kept, 1000);
		session.appendMessage({ role: "user", content: "after", timestamp: 3 });

		const { messages } = session.buildSessionContext();
		expect(messages[0].role).toBe("compactionSummary");
		expect(getMessageEntryId(messages[0])).toBe(compactionId);
		expect(getMessageEntryId(messages[1])).toBe(kept);
		expect(contextIds(messages)).toEqual(expectedEntryIds(session));
	});

	it("returns the same ids after the session is reloaded from disk", async () => {
		using tempDir = TempDir.createSync("@pi-session-message-entry-id-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "one", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		session.appendCustomMessageEntry("note", "injected", false);
		session.appendMessage({ role: "user", content: "two", timestamp: 2 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const before = contextIds(session.buildSessionContext().messages);

		const reopened = await SessionManager.open(session.getSessionFile()!, tempDir.path());
		const after = contextIds(reopened.buildSessionContext().messages);
		expect(after).toEqual(before);
		expect(after.every(id => id !== undefined)).toBe(true);
	});

	it("keeps ids on messages that deobfuscation copies", () => {
		const session = SessionManager.inMemory();
		const obfuscator = new SecretObfuscator([{ type: "plain", content: "sk-live-secret-value" }]);
		const placeholder = obfuscator.obfuscate("sk-live-secret-value");
		session.appendMessage({ role: "user", content: `token ${placeholder}`, timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		const raw = session.buildSessionContext();

		const display = deobfuscateSessionContext(raw, obfuscator);
		expect(display.messages[0]).not.toBe(raw.messages[0]);
		expect(display.messages[0].role === "user" && display.messages[0].content).toBe("token sk-live-secret-value");
		expect(contextIds(display.messages)).toEqual(contextIds(raw.messages));
	});
});
