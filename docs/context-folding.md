# Context folding

Context folding lets the model shrink its own context. The model replaces ranges of older messages with summaries it writes, and can restore a range when it needs the exact text again. The engine is [acp-kernel](https://github.com/ranxianglei/acp-kernel), the compression core of [billion-context](https://github.com/ranxianglei/billion-context). omp runs it in-process: no proxy, no second process, and no third party in the request path.

Folding is off by default. Turn it on with the `contextFold.enabled` setting (Settings, Context tab, or `contextFold.enabled: true` in `~/.omp/agent/config.yml`).

## What changes when folding is on

- Every model request runs through the kernel. User text gets an `<acp ...>mNNNNN</acp>` ref tag, so the model can name a range; `acp_status` lists every range by ref. The model's own replies, tool calls, and tool results are sent unchanged, because a model that sees tags on its own replies copies them into new ones.
- The `compress`, `decompress`, `search_context`, and `acp_status` tools are added to the default tool list.
- When the context grows, the kernel asks the model to fold. omp sends that nudge as a hidden message at the end of the request. The system prompt does not change, so the provider's prompt cache stays valid.
- Threshold and idle auto-compaction do not run. Overflow recovery and manual `/compact` still work.
- Requests keep the session id, so a gateway such as LiteLLM still groups every request from one session.

## Tools

|Tool|What it does|
|---|---|
|`compress`|Replaces one or more ranges (`m00012–m00040 topic` header, then the summary) with summaries the model writes. Ranges inside the protected recent zone (the last 3 messages, the last ~5K tokens, and the latest user message) are skipped, and the tool result says so.|
|`decompress`|Returns the original content of a folded block (`b1`, `b2`, ...). `full: true` restores nested blocks too.|
|`search_context`|Ranks folded blocks by keyword, to find the block to decompress.|
|`acp_status`|Shows context usage, active blocks, and compressible ranges.|

Tool names, descriptions, and parameter schemas come from the kernel, so they change when the kernel is updated.

## How it fits into the session

- `src/session/context-fold/fold.ts`: `ContextFold` owns the kernel state for one session branch. It runs the kernel on every request, before extension `context` handlers, and adds the nudge when the kernel asks for one.
- `src/session/context-fold/messages.ts`: maps agent messages to kernel messages and back. The rebuilt request reuses the original message objects, so thinking signatures, images, tool arguments, and tool error flags reach the provider unchanged.
- `src/session/session-manager.ts`: `getMessageEntryId(message)` gives the kernel a stable id for every message (the id of the session entry that produced it).
- `src/tools/context-fold.ts`: the four tools.

The kernel state is stored in `context-fold-state` custom session entries. A new entry is written at the end of an agent turn only when blocks or refs changed. Reload, `/tree` navigation, session switch, and compaction restore the state from the latest entry on the active branch.

The session file always keeps the full history. Folding changes only what is sent to the model.

## Updating the kernel

The kernel is vendored as TypeScript source in `vendor/acp-kernel/`, taken from the `kernel/` directory of billion-context. npm only publishes old kernel versions, so omp pins an upstream commit. `vendor/acp-kernel/package.json` records the kernel version and the commit.

Do not edit `vendor/acp-kernel/src`, `LICENSE`, `README.md`, `DESIGN.md`, or `PROVENANCE.md` by hand. Fix bugs upstream or in the omp adapter.

To update:

1. Run `bun scripts/sync-acp-kernel.ts` to take billion-context `master`, or `bun scripts/sync-acp-kernel.ts <branch|tag|sha>` for a specific ref.
2. Run `bun install`.
3. Run `bun run --cwd packages/coding-agent check:types`.
4. Run the context-folding tests:

   ```sh
   cd packages/coding-agent
   bun test test/context-fold-messages.test.ts test/agent-session-context-fold.test.ts test/tools/index.test.ts test/tools/provider-schema-compatibility.test.ts test/session-manager/message-entry-id.test.ts
   ```

5. Commit as `chore(vendor): sync acp-kernel <old> -> <new> (<sha>)`.

The script stops without writing anything when upstream adds runtime dependencies or changes the kernel's export subpaths. Both need a matching change to `vendor/acp-kernel/package.json`. Read the upstream history first: `git log <old>..<new> -- kernel` in a billion-context checkout, and `vendor/acp-kernel/DESIGN.md`.

## Attribution

omp uses [billion-context](https://github.com/ranxianglei/billion-context) and its kernel, [acp-kernel](https://github.com/ranxianglei/acp-kernel), by ranxianglei. Both are MIT-licensed with an additional attribution term; see `vendor/acp-kernel/LICENSE`. The message mapping in `src/session/context-fold/messages.ts` is adapted from [billion-context-pi](https://github.com/ranxianglei/billion-context-pi) (MIT).
