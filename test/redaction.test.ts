import {beforeAll, describe, expect, test} from "bun:test";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {redactText} from "../src/digest.ts";
import {runReadTool, type ToolEnv} from "../src/tools.ts";
import {workingDiff} from "../src/workspace.ts";

const assignment = "DB_PASSWORD=fake-secret-value";
const redactedAssignment = "DB_PASSWORD=[redacted]";

describe("prefixed credential redaction", () => {
	test("redactText preserves diff, read_file and grep prefixes", () => {
		const input = [`+${assignment}`, `-${assignment}`, ` ${assignment}`, `12\t${assignment}`, `config.txt:12:${assignment}`].join("\n");
		const expected = [`+${redactedAssignment}`, `-${redactedAssignment}`, ` ${redactedAssignment}`, `12\t${redactedAssignment}`, `config.txt:12:${redactedAssignment}`].join("\n");
		expect(redactText(input)).toBe(expected);
	});

	test("ordinary code lines stay unchanged", () => {
		const input = [
			"const password = 'fake-secret-value';",
			"console.log('DB_PASSWORD=fake-secret-value');",
			"PATH=/usr/bin",
			"export PATH=/usr/bin",
		].join("\n");
		expect(redactText(input)).toBe(input);
	});
});

describe("prefixed credentials in workspace output", () => {
	let repo: string;
	let base: string;
	let env: ToolEnv;

	beforeAll(() => {
		repo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "redact-prefixes-")));
		const g = (...args: string[]) => execFileSync("git", args, {cwd: repo, stdio: "ignore"});
		g("init", "-q");
		g("config", "user.email", "t@t");
		g("config", "user.name", "t");
		fs.writeFileSync(
			join(repo, "config.txt"),
			[
				"DB_PASSWORD=old-fake-value",
				"ordinary = 1",
				"DB_PASSWORD=context-fake-value",
				"const password = 'fake-context-value';",
				"tail = 1",
			].join("\n") + "\n",
		);
		g("add", "-A");
		g("commit", "-qm", "base");
		base = execFileSync("git", ["rev-parse", "HEAD"], {cwd: repo, encoding: "utf8"}).trim();
		fs.writeFileSync(
			join(repo, "config.txt"),
			[
				"DB_PASSWORD=new-fake-value",
				"ordinary = 2",
				"DB_PASSWORD=context-fake-value",
				"const password = 'fake-context-value';",
				"tail = 2",
			].join("\n") + "\n",
		);
		env = {cwd: repo, base, redactPaths: []};
	});

	const expectNoSecrets = (text: string) => {
		expect(text).not.toContain("old-fake-value");
		expect(text).not.toContain("new-fake-value");
		expect(text).not.toContain("context-fake-value");
	};

	test("read_file redacts numbered lines", () => {
		const text = runReadTool(env, "read_file", {path: "config.txt"}).text;
		expectNoSecrets(text);
		expect(text).toContain(`1\t${redactedAssignment}`);
		expect(text).toContain(`3\t${redactedAssignment}`);
	});

	test("grep redacts path and line prefixes", () => {
		const text = runReadTool(env, "grep", {pattern: "PASSWORD"}).text;
		expectNoSecrets(text);
		expect(text).toContain(`config.txt:1:${redactedAssignment}`);
		expect(text).toContain(`config.txt:3:${redactedAssignment}`);
	});

	test("diff redacts added, removed and context lines", () => {
		const text = runReadTool(env, "diff", {}).text;
		expectNoSecrets(text);
		expect(text).toContain(`-${redactedAssignment}`);
		expect(text).toContain(`+${redactedAssignment}`);
		expect(text).toContain(` ${redactedAssignment}`);
		expect(text).toContain(" const password = 'fake-context-value';");
	});

	test("workingDiff redacts the same prefixed lines", () => {
		const text = workingDiff(repo, base, 10000, [])!;
		expectNoSecrets(text);
		expect(text).toContain(`-${redactedAssignment}`);
		expect(text).toContain(`+${redactedAssignment}`);
		expect(text).toContain(` ${redactedAssignment}`);
	});
});
