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

describe("default sleep rule", () => {
	const check = (command: string) => checkBashInterception(command, ["job"], DEFAULT_BASH_INTERCEPTOR_RULES);

	it("redirects sleep-then-check waits to the job tool", () => {
		for (const command of [
			"sleep 280; ssh nos3 'ls -la /data'",
			"sleep 30 && kubectl get pods",
			"sleep 5m",
			"sleep 1.5h; echo done",
			"ssh nos3 'sleep 120; tail -5 /var/log/build.log'",
			'ssh -o BatchMode=yes host "sleep 60 && ls"',
		]) {
			const result = check(command);
			expect({ command, block: result.block }).toEqual({ command, block: true });
			expect(result.suggestedTool).toBe("job");
		}
	});

	// Short sleeps cover startup races, and a blocking wait loop is exactly what should run in the background.
	it("allows short sleeps and blocking wait loops", () => {
		for (const command of [
			"sleep 2 && curl localhost:8080",
			"sleep 0.5",
			"while kill -0 1234; do sleep 10; done",
			"ssh nos3 'while kill -0 1234 2>/dev/null; do sleep 30; done'",
			"echo sleep 300",
		]) {
			expect({ command, block: check(command).block }).toEqual({ command, block: false });
		}
	});

	it("does not block when the job tool is unavailable", () => {
		expect(checkBashInterception("sleep 300", ["read"], DEFAULT_BASH_INTERCEPTOR_RULES).block).toBe(false);
	});
});

describe("BashTool sleep interception", () => {
	// Matches every command after the default rules, so a test can tell which rule fired without running anything.
	const sentinel: BashInterceptorRule = { pattern: ".", tool: "bash", message: "SENTINEL" };
	const ctx = { toolNames: ["bash", "read"] } as AgentToolContext;

	function createTool(options: { withJobs: boolean; activated: string[] }): BashTool {
		const session = {
			settings: {
				get(key: string) {
					if (key === "bashInterceptor.enabled") return true;
					if (key === "async.enabled") return true;
					if (key === "bash.autoBackground.enabled") return false;
					if (key === "bash.autoBackground.thresholdMs") return 60_000;
					return undefined;
				},
				getBashInterceptorRules() {
					return [...DEFAULT_BASH_INTERCEPTOR_RULES, sentinel];
				},
			},
			asyncJobManager: options.withJobs ? {} : undefined,
			activateDiscoveredTools: async (names: string[]) => {
				options.activated.push(...names);
				return names;
			},
		} as unknown as ToolSession;
		return new BashTool(session);
	}

	// `job` is discoverable and often inactive; blocking must still apply and must activate it,
	// or the model is told to use a tool it cannot call.
	it("blocks a foreground sleep and activates the inactive job tool", async () => {
		const activated: string[] = [];
		const tool = createTool({ withJobs: true, activated });
		await expect(tool.execute("call", { command: "sleep 120; ls" }, undefined, undefined, ctx)).rejects.toThrow(
			"Use a background job to wait instead of sleep",
		);
		expect(activated).toEqual(["job"]);
	});

	it("allows sleep inside a command that is already a background job", async () => {
		const activated: string[] = [];
		const tool = createTool({ withJobs: true, activated });
		await expect(
			tool.execute("call", { command: "sleep 120; ls", async: true }, undefined, undefined, ctx),
		).rejects.toThrow("SENTINEL");
		expect(activated).toEqual([]);
	});

	it("does not block sleep when there is no background job support", async () => {
		const activated: string[] = [];
		const tool = createTool({ withJobs: false, activated });
		await expect(tool.execute("call", { command: "sleep 120; ls" }, undefined, undefined, ctx)).rejects.toThrow(
			"SENTINEL",
		);
		expect(activated).toEqual([]);
	});
});
