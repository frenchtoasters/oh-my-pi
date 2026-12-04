#!/usr/bin/env bun
/**
 * Sync the vendored acp-kernel source from upstream billion-context.
 *
 * Usage: bun scripts/sync-acp-kernel.ts [ref]
 *   ref  branch, tag, or full commit SHA in billion-context (default: master)
 *
 * Copies kernel/src and the license and design docs verbatim into vendor/acp-kernel,
 * then records the upstream kernel version and commit in vendor/acp-kernel/package.json.
 * Stops without writing when upstream adds runtime dependencies or changes the export
 * subpaths, because the omp-owned package.json would need a matching change.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const REPO_URL = "https://github.com/ranxianglei/billion-context.git";
const VENDOR_DIR = path.join(import.meta.dir, "..", "vendor", "acp-kernel");
const VENDORED_DOCS = ["LICENSE", "README.md", "DESIGN.md", "PROVENANCE.md"];
/** Upstream export subpaths this package mirrors (persist and panel use node:fs and are not exposed). */
const EXPECTED_UPSTREAM_EXPORTS = [".", "./panel", "./persist", "./wire"];

interface KernelPackageJson {
	version: string;
	dependencies?: Record<string, string>;
	exports?: Record<string, unknown>;
}

interface VendorPackageJson {
	version: string;
	upstream: { repo: string; path: string; commit: string };
	[key: string]: unknown;
}

async function checkout(ref: string, dir: string): Promise<string> {
	if (/^[0-9a-f]{40}$/.test(ref)) {
		await $`git init -q`.cwd(dir);
		await $`git remote add origin ${REPO_URL}`.cwd(dir);
		await $`git fetch -q --depth 1 origin ${ref}`.cwd(dir);
		await $`git checkout -q FETCH_HEAD`.cwd(dir);
	} else {
		await $`git clone -q --depth 1 --branch ${ref} ${REPO_URL} ${dir}`;
	}
	return (await $`git rev-parse HEAD`.cwd(dir).text()).trim();
}

function fail(message: string): never {
	console.error(`sync-acp-kernel: ${message}`);
	process.exit(1);
}

async function main(): Promise<void> {
	const ref = process.argv[2] ?? "master";
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "acp-kernel-"));
	try {
		const commit = await checkout(ref, tmp);
		const kernelDir = path.join(tmp, "kernel");
		const upstream = (await Bun.file(path.join(kernelDir, "package.json")).json()) as KernelPackageJson;

		const deps = Object.keys(upstream.dependencies ?? {});
		if (deps.length > 0) fail(`upstream kernel now has runtime dependencies (${deps.join(", ")}); review before syncing`);
		const exportKeys = Object.keys(upstream.exports ?? {}).sort();
		if (exportKeys.join(",") !== EXPECTED_UPSTREAM_EXPORTS.join(",")) {
			fail(`upstream export subpaths changed to [${exportKeys.join(", ")}]; update vendor/acp-kernel/package.json`);
		}

		const manifestPath = path.join(VENDOR_DIR, "package.json");
		const manifest = (await Bun.file(manifestPath).json()) as VendorPackageJson;
		const previous = `${manifest.version} (${manifest.upstream.commit.slice(0, 12) || "none"})`;

		await fs.rm(path.join(VENDOR_DIR, "src"), { recursive: true, force: true });
		await fs.cp(path.join(kernelDir, "src"), path.join(VENDOR_DIR, "src"), { recursive: true });
		for (const doc of VENDORED_DOCS) {
			await fs.copyFile(path.join(kernelDir, doc), path.join(VENDOR_DIR, doc));
		}

		manifest.version = upstream.version;
		manifest.upstream.commit = commit;
		await Bun.write(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);

		console.log(`acp-kernel ${previous} -> ${upstream.version} (${commit.slice(0, 12)}) from ${ref}`);
		console.log((await $`git diff --stat -- ${VENDOR_DIR}`.nothrow().text()).trim() || "no tracked changes");
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
}

await main();
