import {beforeAll, describe, expect, test} from "bun:test";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {READ_TOOLS, runReadTool, type ToolEnv, toolCallLabel} from "../src/tools.ts";

let repo: string;
let outside: string;
let env: ToolEnv;
const g = (...args: string[]) => execFileSync("git", args, {cwd: repo, stdio: "ignore"});

beforeAll(() => {
	repo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "superego-tools-")));
	outside = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "superego-outside-")));
	fs.writeFileSync(join(outside, "secret.txt"), "outside secret\n");
	g("init", "-q");
	g("config", "user.email", "t@t");
	g("config", "user.name", "t");
	fs.mkdirSync(join(repo, "src"));
	fs.writeFileSync(join(repo, "src/ports.py"), "def holds_port(s, p):\n    return p == s.port\n\ndef port_conflict(a, b):\n    return a.port == b.port\n");
	fs.writeFileSync(join(repo, ".env"), "API_KEY=abc123\nport_conflict=1\n");
	fs.writeFileSync(join(repo, "long.txt"), Array.from({length: 2000}, (_, i) => `line ${i + 1} ${"x".repeat(30)}`).join("\n"));
	g("add", "-A");
	g("commit", "-qm", "base");
	const base = execFileSync("git", ["rev-parse", "HEAD"], {cwd: repo, encoding: "utf8"}).trim();
	// The worker's changes: an edit that drops port_conflict, a new file, a symlink out.
	fs.writeFileSync(join(repo, "src/ports.py"), "def holds_port(s, p):\n    return p == s.port or p in s.extra_ports\n");
	fs.writeFileSync(join(repo, "src/extra.py"), "def parse_extra_ports(v):\n    return []\n");
	fs.symlinkSync(join(outside, "secret.txt"), join(repo, "link.txt"));
	env = {cwd: repo, base, redactPaths: ["**/.env*", "**/*.pem"]};
});

const run = (name: string, args: unknown, e = env) => runReadTool(e, name, args);

describe("read tools", () => {
	test("definitions are four named JSON-schema tools", () => {
		expect(READ_TOOLS.map((t) => t.name)).toEqual(["read_file", "grep", "list_files", "diff"]);
		for (const t of READ_TOOLS) expect(t.parameters.type).toBe("object");
	});

	test("read_file numbers lines, honours offset and limit, and reads the base version", () => {
		const r = run("read_file", {path: "src/ports.py"});
		expect(r.isError).toBe(false);
		expect(r.text).toContain("1\tdef holds_port(s, p):");
		expect(r.text).toContain("extra_ports");
		expect(run("read_file", {path: "long.txt", offset: 10, limit: 2}).text).toMatch(/10\tline 10 .*\n11\tline 11 .*\n… \[lines 12-2000 not shown; call again with offset=12\]/);
		const base = run("read_file", {path: "src/ports.py", at: "base"});
		expect(base.text).toContain("(at base)");
		expect(base.text).toContain("def port_conflict");
		expect(run("read_file", {path: "src/extra.py", at: "base"}).isError).toBe(true);
	});

	test("read_file stops at the result cap and says where to continue", () => {
		const r = run("read_file", {path: "long.txt", limit: 1000});
		expect(r.text.length).toBeLessThan(8500);
		expect(r.text).toMatch(/call again with offset=\d+/);
	});

	test("paths outside the workspace, through symlinks, and redacted paths are refused", () => {
		for (const path of ["../x", join(outside, "secret.txt"), "/etc/passwd", "link.txt"]) {
			const r = run("read_file", {path});
			expect(r.isError).toBe(true);
			expect(r.text).toContain("outside the workspace");
		}
		expect(run("read_file", {path: ".env"}).text).toContain("redactPaths");
		expect(run("read_file", {path: ".env", at: "base"}).isError).toBe(true);
		expect(run("diff", {path: "../"}).isError).toBe(true);
	});

	test("grep finds tracked and new files, never redacted ones", () => {
		const r = run("grep", {pattern: "def (holds_port|parse_extra)"});
		expect(r.text).toContain("src/ports.py:1:def holds_port");
		expect(r.text).toContain("src/extra.py:1:def parse_extra_ports");
		expect(run("grep", {pattern: "port_conflict"}).text).not.toContain(".env");
		expect(run("grep", {pattern: "API_KEY"}).text).toMatch(/^no matches/);
		expect(run("grep", {pattern: "HOLDS", ignoreCase: true, glob: "src/**"}).text).toContain("holds_port");
		expect(run("grep", {pattern: "holds", glob: "*.txt"}).text).toMatch(/^no matches/);
		expect(run("grep", {}).isError).toBe(true);
	});

	test("list_files lists tracked and new files, filters by glob, hides redacted ones", () => {
		const all = run("list_files", {}).text;
		expect(all).toContain("src/extra.py");
		expect(all).toContain("src/ports.py");
		expect(all).not.toContain(".env");
		expect(run("list_files", {glob: "src/*.py"}).text).toMatch(/^2 files/);
	});

	test("diff shows the whole change, one file, or the stat, with new files in full", () => {
		const all = run("diff", {}).text;
		expect(all).toContain("-def port_conflict(a, b):");
		expect(all).toContain("+++ new file src/extra.py");
		expect(all).not.toContain("API_KEY");
		const one = run("diff", {path: "src/ports.py"}).text;
		expect(one).toContain("extra_ports");
		expect(one).not.toContain("extra.py");
		const stat = run("diff", {stat: true}).text;
		expect(stat).toContain("src/ports.py");
		expect(stat).toContain("New untracked files:\n");
		expect(run("diff", {path: "long.txt"}).text).toBe("no changes in long.txt");
		expect(run("diff", {}, {...env, base: undefined}).isError).toBe(true);
	});

	test("unknown tools and bad arguments fail soft", () => {
		expect(run("bash", {cmd: "ls"})).toMatchObject({isError: true});
		expect(run("read_file", "nope")).toMatchObject({isError: true});
		expect(run("read_file", {path: "nope.txt"}).isError).toBe(true);
	});

	test("toolCallLabel is one short line", () => {
		expect(toolCallLabel("grep", {pattern: "a|b", glob: "**/*.py"})).toBe('grep(pattern="a|b", glob="**/*.py")');
		expect(toolCallLabel("read_file", {path: "x", offset: 3})).toBe('read_file(path="x", offset=3)');
	});
});
