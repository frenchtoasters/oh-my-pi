import { describe, expect, test } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { JobTool } from "@oh-my-pi/pi-coding-agent/tools/job";

type PollWait = "5s" | "until-done";

function setup(options: { pollWait?: PollWait; steering?: () => boolean } = {}) {
	const manager = new AsyncJobManager({ onJobComplete: async () => {} });
	const session: ToolSession = {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			"async.enabled": true,
			...(options.pollWait ? { "async.pollWaitDuration": options.pollWait } : {}),
		}),
		asyncJobManager: manager,
		hasQueuedSteering: options.steering,
	};
	return { manager, tool: new JobTool(session) };
}

/** A job that finishes when `finish()` is called, or fails when `fail()` is called. */
function controlledJob(manager: AsyncJobManager, label: string) {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const id = manager.register("bash", label, () => promise);
	return { id, finish: () => resolve(`${label} done`), fail: () => reject(new Error(`${label} broke`)) };
}

function text(result: { content: { type: string; text?: string }[] }): string {
	return result.content.map(c => c.text ?? "").join("");
}

describe("JobTool poll", () => {
	test("one call waits for every polled job, not just the first to finish", async () => {
		const { manager, tool } = setup();
		const fast = controlledJob(manager, "fast");
		const slow = controlledJob(manager, "slow");

		let settled = false;
		const call = tool.execute("call-1", { poll: [fast.id, slow.id] }).then(r => {
			settled = true;
			return r;
		});
		fast.finish();
		await Bun.sleep(700);
		expect(settled).toBe(false);

		slow.finish();
		const result = await call;
		expect(result.details?.jobs.map(j => j.status)).toEqual(["completed", "completed"]);
		expect(text(result)).toContain("fast done");
		expect(text(result)).toContain("slow done");
		expect(text(result)).not.toContain("Still Running");
	});

	// A finished job's duration must stop at its finish time while the call keeps waiting on others.
	test("a finished job keeps its own duration while others still run", async () => {
		const { manager, tool } = setup();
		const fast = controlledJob(manager, "fast");
		const slow = controlledJob(manager, "slow");
		const call = tool.execute("call-1", { poll: [fast.id, slow.id] });
		fast.finish();
		await Bun.sleep(600);
		slow.finish();
		const result = await call;
		const duration = (id: string) => result.details?.jobs.find(j => j.id === id)?.durationMs ?? -1;
		expect(duration(fast.id)).toBeLessThan(200);
		expect(duration(slow.id)).toBeGreaterThanOrEqual(500);
	});

	test("progress updates go to the same call while it waits", async () => {
		const { manager, tool } = setup();
		const job = controlledJob(manager, "build");
		const updates: string[][] = [];
		const call = tool.execute("call-1", { poll: [job.id] }, undefined, update => {
			updates.push(update.details?.jobs.map(j => j.status) ?? []);
		});
		await Bun.sleep(1_200);
		job.finish();
		await call;
		expect(updates.length).toBeGreaterThanOrEqual(2);
		expect(updates.every(statuses => statuses[0] === "running")).toBe(true);
	});

	test("returns as soon as a polled job fails, reporting the others as still running", async () => {
		const { manager, tool } = setup();
		const broken = controlledJob(manager, "broken");
		const other = controlledJob(manager, "other");
		const call = tool.execute("call-1", { poll: [broken.id, other.id] });
		broken.fail();
		const result = await call;
		expect(result.details?.jobs.find(j => j.id === broken.id)?.status).toBe("failed");
		expect(text(result)).toContain("broken broke");
		expect(text(result)).toContain("Still Running (1)");
		other.finish();
	});

	test("stops waiting when the user queues a steering message, and says why", async () => {
		let steering = false;
		const { manager, tool } = setup({ steering: () => steering });
		const job = controlledJob(manager, "long");
		const call = tool.execute("call-1", { poll: [job.id] });
		await Bun.sleep(100);
		steering = true;
		const result = await call;
		expect(manager.getJob(job.id)?.status).toBe("running");
		expect(text(result)).toContain("Stopped waiting because the user sent a message");
		job.finish();
	});

	test("a configured time limit still returns while jobs run", async () => {
		const { manager, tool } = setup({ pollWait: "5s" });
		const job = controlledJob(manager, "long");
		const started = Date.now();
		const result = await tool.execute("call-1", { poll: [job.id] });
		expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
		expect(text(result)).toContain("Still Running (1)");
		expect(text(result)).not.toContain("Stopped waiting");
		job.finish();
	}, 10_000);

	test("abort ends the wait without cancelling the job", async () => {
		const { manager, tool } = setup();
		const job = controlledJob(manager, "long");
		const controller = new AbortController();
		const call = tool.execute("call-1", { poll: [job.id] }, controller.signal);
		controller.abort();
		await call;
		expect(manager.getJob(job.id)?.status).toBe("running");
		job.finish();
	});
});
