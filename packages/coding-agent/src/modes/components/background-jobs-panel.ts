import { type Component, truncateToWidth } from "@oh-my-pi/pi-tui";
import type { AsyncJobSnapshotItem } from "../../session/agent-session";
import { formatDuration, replaceTabs } from "../../tools/render-utils";
import { theme } from "../theme/theme";

const MAX_VISIBLE_JOBS = 5;

/**
 * Running background jobs, pinned above the editor. It reads the job list on every render, so
 * it stays in place while the chat scrolls and disappears when nothing is running.
 */
export class BackgroundJobsPanel implements Component {
	constructor(
		readonly getRunningJobs: () => readonly AsyncJobSnapshotItem[],
		readonly now: () => number = Date.now,
	) {}

	render(width: number): string[] {
		const jobs = this.getRunningJobs();
		if (jobs.length === 0) return [];

		const indent = "  ";
		const now = this.now();
		const lines = ["", indent + theme.bold(theme.fg("accent", "Background jobs"))];
		for (const job of jobs.slice(0, MAX_VISIBLE_JOBS)) {
			const elapsed = formatDuration(Math.max(0, now - job.startTime));
			const head = `${indent}${theme.fg("warning", theme.status.running)} ${theme.fg("accent", job.id)} ${theme.fg("dim", `[${job.type}] ${elapsed}`)}  `;
			const label = replaceTabs(job.label.replace(/\s*\n\s*/g, " "));
			lines.push(`${head}${label}`);
		}
		if (jobs.length > MAX_VISIBLE_JOBS) {
			lines.push(theme.fg("muted", `${indent}  +${jobs.length - MAX_VISIBLE_JOBS} more`));
		}
		return lines.map(line => truncateToWidth(line, width));
	}

	invalidate(): void {}
}
