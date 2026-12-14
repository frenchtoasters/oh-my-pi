import { describe, expect, it } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { type BashInterceptorRule, DEFAULT_BASH_INTERCEPTOR_RULES } from "../../src/config/settings-schema";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { checkBashInterception } from "../../src/tools/bash-interceptor";

function createBashTool(rules: BashInterceptorRule[]): BashTool {
	const session = {
		settings: {
			get(key: string) {
				if (key === "bashInterceptor.enabled") return true;
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				return undefined;
			},
			getBashInterceptorRules() {
				return rules;
			},
		},
	} as unknown as ToolSession;

	return new BashTool(session);
}

describe("BashTool interception", () => {
	it("checks the original command before leading cd normalization", async () => {
		const tool = createBashTool([
			{
				pattern: "^\\s*cd\\s+",
				tool: "bash",
				message: "Do not hide directory changes in the command string.",
			},
		]);

		await expect(
			tool.execute("tool-call", { command: "cd packages/coding-agent && echo ok" }, undefined, undefined, {
				toolNames: ["bash"],
			} as AgentToolContext),
		).rejects.toThrow("Do not hide directory changes");
	});

	it("checks the cwd-normalized command after leading cd normalization", async () => {
		const tool = createBashTool([
			{
				pattern: "^\\s*cat\\s+",
				tool: "read",
				message: "Use read instead.",
			},
		]);

		await expect(
			tool.execute("tool-call", { command: "cd packages/coding-agent && cat package.json" }, undefined, undefined, {
				toolNames: ["read"],
			} as AgentToolContext),
		).rejects.toThrow("Use read instead");
	});
});

describe("default sed -n line-range rule", () => {
	const check = (command: string) => checkBashInterception(command, ["read"], DEFAULT_BASH_INTERCEPTOR_RULES);

	it("redirects local line-range reads to read with a path selector", () => {
		for (const command of ["sed -n 185,380p main.tf", "sed -n '50,150p' src/a.ts | grep x", 'sed -n "5p" file']) {
			const result = check(command);
			expect(result.block).toBe(true);
			expect(result.suggestedTool).toBe("read");
			expect(result.message).toContain('read(path="file:50-150")');
		}
	});

	// read has no remote access without sshfs, so commands run on other hosts must pass through.
	it("allows sed -n on stdin and inside ssh", () => {
		for (const command of [
			"sed -n 1,40p",
			"git log | sed -n 1,5p",
			"ssh host 'sed -n 1,40p /var/log/app.log'",
			"sed -n '/start/,/end/p' file",
		]) {
			expect(check(command).block).toBe(false);
		}
	});
});
