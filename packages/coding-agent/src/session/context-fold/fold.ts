/**
 * Per-session context folding through the vendored acp-kernel.
 *
 * The kernel decides which ranges are foldable, applies the model's `compress` calls,
 * and rebuilds the request view with folded ranges replaced by their summaries. This
 * class owns the kernel state for one session branch: it restores the state from the
 * branch's `context-fold-state` custom entries, runs the kernel on every model request,
 * and appends a new entry whenever folds or refs change.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type CompressionCore,
	type CompressionState,
	type Config,
	createCore,
	createInitialState,
	defaultConfig,
	type NudgeDecision,
	renderNudgeText,
	viableRanges,
} from "acp-kernel";
import { getMessageEntryId, type SessionEntry, type SessionManager } from "../session-manager";
import { type CoreProjection, fromCoreMessages, toCoreMessages } from "./messages";

/** customType of the session entries that persist the kernel state. */
export const CONTEXT_FOLD_STATE_TYPE = "context-fold-state";
/** customType of the hidden message that carries a kernel nudge to the model. */
export const CONTEXT_FOLD_NUDGE_TYPE = "context-fold-nudge";

const countTokens = (text: string): number => Math.ceil(text.length / 4);

/**
 * Identity of the fold layout. The kernel rewrites per-request bookkeeping (lastPassIds,
 * tokenSnapshot) on every turn, so persisting on any change would append an entry per
 * request. Blocks (including their active flag) and the ref map are what resume needs.
 */
function stateFingerprint(state: CompressionState): string {
	return Bun.hash(JSON.stringify([state.blocks, state.messageRefs])).toString(36);
}

/** Latest persisted kernel state on `branch`, or a fresh state when none exists. */
export function restoreFoldState(branch: readonly SessionEntry[]): CompressionState {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === CONTEXT_FOLD_STATE_TYPE && entry.data) {
			return structuredClone(entry.data as CompressionState);
		}
	}
	return createInitialState();
}

export interface FoldTurn {
	messages: AgentMessage[];
	nudge?: NudgeDecision;
}

export class ContextFold {
	readonly core: CompressionCore = createCore({
		countTokens,
		warn: message => logger.warn("acp-kernel", { message }),
	});
	#state: CompressionState;
	#persisted: string;
	#contextWindow: number;
	#config: Config;
	/** Prompt tokens the provider last reported; 0 until the first successful reply. */
	#tokenCount = 0;
	/** Token count the kernel used for the last request (reported, or estimated before the first report). */
	#lastTokenCount = 0;
	/** Projection and kernel output from the last request, for the tools to address. */
	#lastProjection: CoreProjection | undefined;

	constructor(branch: readonly SessionEntry[], contextWindow: number) {
		this.#state = restoreFoldState(branch);
		this.#persisted = stateFingerprint(this.#state);
		this.#contextWindow = contextWindow;
		this.#config = defaultConfig(contextWindow);
	}

	get state(): CompressionState {
		return this.#state;
	}

	get config(): Config {
		return this.#config;
	}

	/** Token count the kernel used for the last request, for status reports. */
	get tokenCount(): number {
		return this.#lastTokenCount;
	}

	/** Cores of the last request view; undefined before the first request. */
	get lastProjection(): CoreProjection | undefined {
		return this.#lastProjection;
	}

	/** Reload state after the branch changed (tree navigation, session switch, compaction). */
	restore(branch: readonly SessionEntry[]): void {
		this.#state = restoreFoldState(branch);
		this.#persisted = stateFingerprint(this.#state);
		this.#lastProjection = undefined;
	}

	setContextWindow(contextWindow: number): void {
		if (contextWindow === this.#contextWindow) return;
		this.#contextWindow = contextWindow;
		this.#config = defaultConfig(contextWindow);
	}

	/** Record the prompt size the provider last reported, used for the kernel's pressure decisions. */
	setTokenCount(tokens: number): void {
		this.#tokenCount = tokens;
	}

	/** Replace the kernel state, for example after a `compress` or `decompress` call. */
	setState(state: CompressionState): void {
		this.#state = state;
	}

	/**
	 * Fold `messages` for one model request. Returns the input unchanged when any
	 * message has no session entry id, because a partial projection could drop it.
	 */
	transform(messages: AgentMessage[]): FoldTurn {
		const projection = toCoreMessages(messages, getMessageEntryId, countTokens);
		if (!projection) {
			logger.debug("context-fold: message without entry id, sending context unchanged");
			this.#lastProjection = undefined;
			return { messages };
		}
		// Before the provider reports usage (first request, or after an error), estimate from the
		// projected messages and say so; the kernel holds pressure nudges until a usage reading lands.
		const reported = this.#tokenCount > 0;
		const tokenCount = reported
			? this.#tokenCount
			: projection.cores.reduce((sum, core) => sum + countTokens(core.text ?? "") + (core.thinkingTokens ?? 0), 0);
		const turn = this.core.processTurn({
			messages: projection.cores,
			state: this.#state,
			config: this.#config,
			tokenCount,
			tokenCountSource: reported ? "usage" : "estimate",
			renderTags: "text-only",
		});
		this.#lastTokenCount = tokenCount;
		this.#state = turn.state;
		this.#lastProjection = projection;
		const folded = fromCoreMessages(turn.messages, projection);
		// The kernel throttles nudges by context growth; render one only when it asks. The nudge is a
		// trailing hidden message, so the cached prefix and the system prompt stay unchanged.
		if (turn.nudge?.shouldInject) {
			turn.nudge.compressibleRanges = viableRanges(turn.nudge.compressibleRanges);
			folded.push({
				role: "custom",
				customType: CONTEXT_FOLD_NUDGE_TYPE,
				content: renderNudgeText(turn.nudge).text,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			});
		}
		return { messages: folded, nudge: turn.nudge };
	}

	/** Append the state to the session when folds or refs changed since the last write. */
	persist(sessionManager: SessionManager): void {
		const fingerprint = stateFingerprint(this.#state);
		if (fingerprint === this.#persisted) return;
		sessionManager.appendCustomEntry(CONTEXT_FOLD_STATE_TYPE, this.#state);
		this.#persisted = fingerprint;
	}
}
