import {afterAll, beforeAll, describe, expect, test} from "bun:test";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {homedir, tmpdir} from "node:os";
import {join, relative} from "node:path";

import {runReadTool, type ToolEnv} from "../src/tools.ts";
import {workingDiff} from "../src/workspace.ts";

describe("absolute and home redactPaths in git output", () => {
	let repo: string;
	let base: string;
	let globs: string[];

	beforeAll(() => {
		repo = fs.realpathSync(fs.mkdtempSync(join(homedir(), "superego-redact-paths-")));
		const g = (...args: string[]) => execFileSync("git", args, {cwd: repo, stdio: "ignore"});
		g("init", "-q");
		g("config", "user.email", "t@t");
		g("config", "user.name", "t");
		fs.mkdirSync(join(repo, "src"));
		for (const name of ["absolute.txt", "home.txt", "visible.txt"]) fs.writeFileSync(join(repo, "src", name), "base\n");
		g("add", "-A");
		g("commit", "-qm", "base");
		base = execFileSync("git", ["rev-parse", "HEAD"], {cwd: repo, encoding: "utf8"}).trim();
		for (const [name, marker] of [["absolute.txt", "ABSOLUTE-CHANGED"], ["home.txt", "HOME-CHANGED"], ["visible.txt", "VISIBLE-CHANGED"]] as const) {
			fs.writeFileSync(join(repo, "src", name), `${marker}\n`);
		}
		const absolute = join(repo, "src", "absolute.txt");
		const home = join(repo, "src", "home.txt");
		globs = [absolute, `~/${relative(homedir(), home).replaceAll("\\", "/")}`];
	});

	afterAll(() => fs.rmSync(repo, {recursive: true, force: true}));

	const expectExcluded = (text: string, withContent = true) => {
		expect(text).not.toContain("absolute.txt");
		expect(text).not.toContain("home.txt");
		expect(text).not.toContain("ABSOLUTE-CHANGED");
		expect(text).not.toContain("HOME-CHANGED");
		expect(text).toContain("visible.txt");
		if (withContent) expect(text).toContain("VISIBLE-CHANGED");
	};

	const outputs = (env: ToolEnv) => [
		workingDiff(env.cwd, env.base!, 10000, env.redactPaths)!,
		runReadTool(env, "diff", {}).text,
		runReadTool(env, "diff", {stat: true}).text,
		runReadTool(env, "grep", {pattern: "CHANGED"}).text,
	];

	test("workingDiff, diff, stat and grep exclude absolute and home paths", () => {
		const env: ToolEnv = {cwd: repo, base, redactPaths: globs};
		const [workspace, diff, stat, grep] = outputs(env);
		expectExcluded(workspace);
		expectExcluded(diff);
		expectExcluded(stat, false);
		expectExcluded(grep);
	});

	test("home globs above the repo are excluded without outside-pathspec errors", () => {
		const env: ToolEnv = {cwd: repo, base, redactPaths: [join(repo, "src", "absolute.txt"), "~/**/home.txt"]};
		const [workspace, diff, stat, grep] = outputs(env);
		expectExcluded(workspace);
		expectExcluded(diff);
		expectExcluded(stat, false);
		expectExcluded(grep);
	});

	test("exclusions work from a repo subfolder and a symlinked cwd", () => {
		const linkParent = fs.mkdtempSync(join(tmpdir(), "superego-redact-link-"));
		const link = join(linkParent, "cwd");
		fs.symlinkSync(join(repo, "src"), link);
		for (const cwd of [join(repo, "src"), link]) {
			const env: ToolEnv = {cwd, base, redactPaths: globs};
			const [workspace, diff, stat, grep] = outputs(env);
			expectExcluded(workspace);
			expectExcluded(diff);
			expectExcluded(stat, false);
			expectExcluded(grep);
		}
	});
});
