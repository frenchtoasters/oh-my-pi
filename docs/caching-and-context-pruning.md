# Caching & Context Pruning Improvements

## Overview

The coding agent manages two related concerns. **Context pruning** keeps conversation history within the model's context window. **Prompt caching** raises the Anthropic and OpenAI server-side KV cache hit rate to reduce API cost, because cache reads cost 0.1x uncached input. The work spans Jan-May 2026 and raised cache hit rates from about 60-70% to about 85-92%.

The per-request pruning strategies that earlier versions of this document described were removed in December 2026. These were deduplication, error purge, supersede writes, and the `computePruneState` and `applyPruneState` split. After the freeze-prefix change they never pruned anything, because every recompute froze the whole message array first. Compaction (`compaction.ts` and `pruning.ts`) is unchanged.

---

## 1. Context Lifecycle

The main loop: user prompt enters the agent session, passes through `transformContext` (extension `context` handlers), hits the LLM, returns a response, checks triggers, and either loops back or enters compaction.

```
                 User Prompt
                      |
                      v
                Agent Session  <--------------------+
                      |                             |
                      v                             |
               transformContext                     |
                      |                             |
                      v                             |
                 LLM Request                        |
                      |                             |
                      v                             |
              Assistant Response                    |
                      |                             |
                      v                             |
              Check Triggers -----(none)------------+
                      |
          +-----------+-----------+-----------+
          |           |           |           |
     threshold   iteration    idle 120s   overflow
        75%         15          >100K     /compact
          |           |           |           |
          +-----------+-----------+-----------+
                      |
                      v
             Compaction Pipeline
                      |
         +------------+------------+
         |            |            |
    Prune tool   Find cut    Summarize
     outputs      point       history
                      |
                      v
              Replace messages
                      |
                      v
                      +---> back to Agent Session
```

**Triggers for compaction:**
- Token threshold: 75% of context window consumed
- Iteration count: 15 assistant turns (if >50% full)
- Idle timer: 120s inactivity at >100K tokens
- Overflow error recovery
- Manual `/compact` command

---

## 2. Anthropic Cache Breakpoint Strategy (Apr 29)

Four breakpoints placed:
1. System prompt (stable across session)
2. Tool definitions (stable unless MCP tools change)
3-4. Last N messages **regardless of role** (was: user-only; now role-agnostic backward loop)

This fixed poor hit rates in assistant-heavy tool-use tails.

```
+==========================================+
|  System Prompt          [breakpoint 1]   |  <- stable across session
+==========================================+
|  Tool Definitions       [breakpoint 2]   |  <- stable unless MCP change
+==========================================+
|                                          |
|  Earlier Messages                        |
|                                          |
+------------------------------------------+
|  Recent Messages        [breakpoint 3-4] |  <- latest N msgs (role-agnostic)
+==========================================+
```

---

## 3. Structured System Prompt Blocks (Apr 30)

Subagent prompts split into:
- **Stable block** — shared base prompt with `_cacheHint` tag + cache breakpoint
- **Dynamic block** — task-specific instructions

```
BEFORE: Monolithic prompt per subagent
+--------------------------------------+
|  [Entire prompt - unique per agent]  |  <- cache miss every time
+--------------------------------------+

AFTER: Stable + Dynamic blocks
+--------------------------------------+
|  STABLE block (shared base)          |
|  - Default agent prompt              |  <- cache HIT (shared across
|  - _cacheHint tag                    |     all subagents of same class)
|  - cache breakpoint placed here      |
+--------------------------------------+
|  DYNAMIC block (per-agent)           |
|  - Task-specific instructions        |  <- unique per agent
|  - Context / assignment              |
+--------------------------------------+
```

Effect: All subagents of the same class (e.g., all `task` agents) share one cached prefix via Anthropic's KV cache.

---

## 4. Compaction Trigger Alignment (May 8)

| Setting | Before | After |
|---------|--------|-------|
| `idleEnabled` | `false` | `true` |
| `idleThresholdTokens` | 200K | 100K |
| `idleTimeoutSeconds` | 300s | 120s |
| Reserve formula | `max(15% window, 16K)` | `max(25% window, 16K)` -> triggers at ~75% |
| `iterationThreshold` | none | 15 turns |

---

## 5. Cache Retention (May 11)

| Setting | Before | After | Cost |
|---------|--------|-------|------|
| `cacheRetention` | `"short"` (5min TTL) | `"long"` (1hr TTL) | Zero (Anthropic charges same) |

---

## 6. Output Size Control — Middle Elision (May 13)

Multi-layer pipeline in `streaming-output.ts`:

1. **Column cap** — 1024 chars/line (prevents minified-line bloat)
2. **Line cap** — 3000 lines
3. **Byte cap** — 50KB windowed tail buffer, UTF-8 safe
4. **Middle elision** — keep head + tail bytes, `[... X bytes elided ...]` in middle
5. **Spill decision** — >30KB goes to `artifact://ID`; tail kept in context with reference

```
Raw Tool Output
      |
      v
Column Cap (maxColumns: 1024 chars/line)
      |
      v
Line Cap (maxLines: 3000)
      |
      v
Byte Cap (maxBytes: 50KB windowed tail)
      |
      v
Middle Elision (headBytes + tailBytes)
      |
      v
Spill Decision (artifactSpillThreshold: 30KB)
      |
  +---+---+
  |       |
  v       v
Below   Above
30KB    30KB
  |       |
  v       v
Inline  Save full output to artifact://ID
in      Keep tail in context + reference
context
```

---

## 7. Token Input Reduction (cumulative)

| Change | Savings |
|--------|---------|
| `read.defaultLimit` 500 -> 300 | ~40% per read call |
| `artifactSpillThreshold` 50 -> 30KB | 5-7.5K tokens/spill |
| Web search noise removal | 200-500 tokens/search |
| Per-line truncation (2000 chars) | Bounds minified files |
| URL fetch limit 300 -> 200 | ~33% per URL read |

---

## 8. OpenAI Remote Compaction (Jan 28)

For OpenAI/Codex models: uses the provider's native `/compact` endpoint rather than a separate LLM summarization call. Builds native history format, trims to fit, POSTs, and stores the compacted conversation.

```
1. Build native history format from AgentMessages
2. Trim input to fit context window (keep user msgs)
3. POST to model's /compact endpoint
4. Receive compacted conversation
5. Store as replacement history
6. Preserve data across compaction cycles

Benefits:
  - Provider-native summarization (better quality)
  - No extra LLM call needed
  - Maintains tool call ID consistency
```

---

## 9. Plan Mode Compact-and-Execute (May)

When a plan is approved, the planning transcript is compacted with planning-specific instructions, producing a fresh summary as the cache anchor. Execution starts with a clean window containing only the rationale.

---

## Evolution Timeline

```
Jan 28        Apr 29              Apr 30                May 8
OpenAI     -> Cache strategy   -> Structured prompt  -> Compaction trigger ->
remote        alignment           blocks                alignment
compaction

May 11                    May 13
Cache retention        -> Middle
                          elision
```

---

## Cumulative Impact

| Metric | Before | After |
|--------|--------|-------|
| Prompt cache hit rate | ~60-70% | ~85-92% |
| Compaction trigger point | ~85% of window | ~75% + idle + iteration |
| Per-tool-call context | unbounded | capped (lines/bytes/columns/middle-elision) |
| Subagent cache sharing | 0% | shared stable prefix |

---

## Key Source Files

| File | Role |
|------|------|
| `packages/coding-agent/src/session/compaction/compaction.ts` | Compaction pipeline orchestration |
| `packages/coding-agent/src/session/compaction/pruning.ts` | Pruning integration |
| `packages/coding-agent/src/session/streaming-output.ts` | OutputSink with caps and middle elision |
| `packages/coding-agent/src/session/compaction/branch-summarization.ts` | History summarization for compaction |
| `packages/coding-agent/src/modes/components/status-line/context-thresholds.ts` | UI threshold indicators |
| `packages/coding-agent/src/modes/utils/context-usage.ts` | Token usage calculation |
