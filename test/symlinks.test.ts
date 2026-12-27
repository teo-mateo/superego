import {beforeAll, describe, expect, test} from "bun:test";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {runReadTool, type ToolEnv} from "../src/tools.ts";
import {workingDiff} from "../src/workspace.ts";

let repo: string;
let outside: string;
let base: string;
let env: ToolEnv;

beforeAll(() => {
	repo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "symlink-repo-")));
	outside = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "symlink-outside-")));
	const g = (...args: string[]) => execFileSync("git", args, {cwd: repo, stdio: "ignore"});
	g("init", "-q");
	g("config", "user.email", "t@t");
	g("config", "user.name", "t");
	fs.writeFileSync(join(repo, "safe.txt"), "SAFE-TARGET-CONTENT\n");
	fs.writeFileSync(join(repo, "private.pem"), "REDACTED-TARGET-SECRET\n");
	g("add", "-A");
	g("commit", "-qm", "base");
	base = execFileSync("git", ["rev-parse", "HEAD"], {cwd: repo, encoding: "utf8"}).trim();
	fs.writeFileSync(join(outside, "outside.txt"), "OUTSIDE-SECRET\n");
	fs.symlinkSync(join(outside, "outside.txt"), join(repo, "outside-link.txt"));
	fs.symlinkSync(join(repo, "private.pem"), join(repo, "redacted-link.txt"));
	fs.symlinkSync(join(repo, "safe.txt"), join(repo, "safe-link.txt"));
	env = {cwd: repo, base, redactPaths: ["**/*.pem"]};
});

function expectSafeOutput(text: string) {
	expect(text).not.toContain("OUTSIDE-SECRET");
	expect(text).not.toContain("REDACTED-TARGET-SECRET");
	expect(text).toContain("outside-link.txt (symlink, not read: outside the workspace)");
	expect(text).toContain("redacted-link.txt (symlink, not read: matches redactPaths)");
	expect(text).toContain("safe-link.txt");
	expect(text).toContain("SAFE-TARGET-CONTENT");
}

describe("untracked symlinks in workspace output", () => {
	test("diff confines links and preserves safe in-workspace links", () => {
		expectSafeOutput(runReadTool(env, "diff", {}).text);
	});

	test("workingDiff confines links and preserves safe in-workspace links", () => {
		expectSafeOutput(workingDiff(repo, base, 10000, env.redactPaths)!);
	});

	test("diff stat keeps refused link labels", () => {
		const text = runReadTool(env, "diff", {stat: true}).text;
		expect(text).toContain("outside-link.txt (symlink, not read: outside the workspace)");
		expect(text).toContain("redacted-link.txt (symlink, not read: matches redactPaths)");
		expect(text).toContain("safe-link.txt");
	});

	test("an outside link alone is still listed in every diff view", () => {
		const onlyRepo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "symlink-only-repo-")));
		const onlyOutside = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "symlink-only-outside-")));
		const g = (...args: string[]) => execFileSync("git", args, {cwd: onlyRepo, stdio: "ignore"});
		g("init", "-q");
		g("config", "user.email", "t@t");
		g("config", "user.name", "t");
		fs.writeFileSync(join(onlyRepo, "tracked.txt"), "base\n");
		g("add", "-A");
		g("commit", "-qm", "base");
		const onlyBase = execFileSync("git", ["rev-parse", "HEAD"], {cwd: onlyRepo, encoding: "utf8"}).trim();
		fs.writeFileSync(join(onlyOutside, "outside.txt"), "ONLY-OUTSIDE-SECRET\n");
		fs.symlinkSync(join(onlyOutside, "outside.txt"), join(onlyRepo, "outside-link.txt"));
		const onlyEnv = {cwd: onlyRepo, base: onlyBase, redactPaths: []};
		const label = "outside-link.txt (symlink, not read: outside the workspace)";
		for (const text of [
			runReadTool(onlyEnv, "diff", {}).text,
			runReadTool(onlyEnv, "diff", {stat: true}).text,
			workingDiff(onlyRepo, onlyBase, 10000, [])!,
		]) {
			expect(text).toContain(label);
			expect(text).not.toContain("ONLY-OUTSIDE-SECRET");
			expect(text).not.toContain("no changes");
		}
	});
});
