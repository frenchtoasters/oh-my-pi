Manages background jobs: poll to wait for completion, cancel to stop running jobs.

You **MUST NOT** use `sleep` commands, `read jobs://` loops, or repeated status checks to wait for background jobs.

{{#if hasUI}}
The user sees running jobs in a panel above the input, and each job's result is delivered to you as a follow-up message when it finishes. To wait for a result, end your turn; you will be resumed with it. You **SHOULD NOT** call `poll` just to wait, because it blocks the conversation. Use `poll` only when you have nothing else to do in this turn and the user asked you to wait.
{{else}}
Pass `poll` to wait for one or more background jobs. One call waits until every polled job has finished, so you **SHOULD** make one call, not a loop. It returns early when a polled job fails, the user sends a message, or the user's configured poll limit elapses; the result says which jobs are still running. Calling with no `poll` and no `cancel` waits on every running background job.
{{/if}}

To wait on something omp did not start (a remote process, a deploy, a file appearing), start one background bash command that blocks until it is done, such as `ssh host 'while kill -0 <pid> 2>/dev/null; do sleep 10; done'`. You **MUST NOT** repeat `sleep N; check` bash calls.

If a job looks stalled, inspect `read jobs://<id>` for new output. If it has hung or is producing nothing useful, cancel it via `cancel` and try a different approach.

Pass `cancel` to stop one or more running background jobs (started via async tool execution or bash auto-backgrounding). You **SHOULD** cancel jobs that are no longer needed or stuck. You **MAY** inspect jobs first with `read jobs://` or `read jobs://<job-id>`.

`poll` and `cancel` may be combined in a single call: cancellations apply first, then polling waits on the remaining ids. When only `cancel` is provided the call returns immediately without waiting.
