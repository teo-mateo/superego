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
});
