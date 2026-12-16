import { beforeAll, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { visibleWidth } from "@oh-my-pi/pi-tui";
import { BackgroundJobsPanel } from "../src/modes/components/background-jobs-panel";
import { initTheme } from "../src/modes/theme/theme";
import type { AsyncJobSnapshotItem } from "../src/session/agent-session";

beforeAll(async () => {
	await initTheme();
});

const NOW = 1_000_000;

function job(id: string, label: string, ageMs = 0): AsyncJobSnapshotItem {
	return { id, type: "bash", status: "running", label, startTime: NOW - ageMs, background: true };
}

function plain(lines: string[]): string[] {
	return lines.map(line => Bun.stripANSI(line));
}

describe("BackgroundJobsPanel", () => {
	// An empty panel must take no rows, or the editor jumps whenever jobs come and go.
	it("renders nothing when no job is running", () => {
		expect(new BackgroundJobsPanel(() => []).render(80)).toEqual([]);
	});

	it("lists each running job with its id, elapsed time, and label", () => {
		const panel = new BackgroundJobsPanel(
			() => [job("bg_1", "cargo build", 65_000)],
			() => NOW,
		);
		const text = plain(panel.render(80)).join("\n");
		expect(text).toContain("Background jobs");
		expect(text).toContain("bg_1");
		expect(text).toContain("1m5s");
		expect(text).toContain("cargo build");
	});

	// The panel reads the list on every render; this is what keeps it live without re-adding it to the chat.
	it("reflects the current job list on each render", () => {
		let jobs = [job("bg_1", "first")];
		const panel = new BackgroundJobsPanel(
			() => jobs,
			() => NOW,
		);
		expect(plain(panel.render(80)).join("\n")).toContain("bg_1");
		jobs = [];
		expect(panel.render(80)).toEqual([]);
	});

	it("caps the list and counts the rest", () => {
		const jobs = Array.from({ length: 8 }, (_, i) => job(`bg_${i + 1}`, `job ${i + 1}`));
		const lines = plain(
			new BackgroundJobsPanel(
				() => jobs,
				() => NOW,
			).render(80),
		);
		expect(lines.filter(line => line.includes("bg_")).length).toBe(5);
		expect(lines.at(-1)).toContain("+3 more");
	});

	it("keeps every line within the width, even for long multi-line labels", () => {
		const label = `ssh host 'while kill -0 1; do sleep 10; done'\n${"x".repeat(200)}\tend`;
		const lines = new BackgroundJobsPanel(
			() => [job("bg_1", label)],
			() => NOW,
		).render(40);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		expect(lines.join("")).not.toContain("\t");
	});
});

describe("AsyncJobManager background flag", () => {
	// Auto-background bash registers detached=false so commands that finish under the threshold never show in the panel.
	it("defaults to detached and can be detached later", async () => {
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const { promise, resolve } = Promise.withResolvers<string>();
		const detached = manager.register("task", "t", () => promise);
		const inline = manager.register("bash", "b", () => promise, { background: false });
		expect(manager.getJob(detached)?.background).toBe(true);
		expect(manager.getJob(inline)?.background).toBe(false);
		manager.setBackground(inline);
		expect(manager.getJob(inline)?.background).toBe(true);
		resolve("done");
		await manager.waitForAll();
	});
});
