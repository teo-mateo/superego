// Read-only tools the overseer may call during the brief and the completion check, so it can
// look at the workspace itself instead of judging a fixed snapshot. Never writes, never runs
// anything but git plumbing. Every path stays inside cwd (symlinks resolved), redactPaths
// matches are refused, and every result is redacted and capped.

import {realpathSync} from "node:fs";
import {isAbsolute, relative, resolve, sep} from "node:path";

import {redactText, touchesRedactedPath} from "./digest.ts";
import {git, readText, resolveWorkspacePath} from "./workspace.ts";

export const TOOL_RESULT_CHARS = 8000;
const READ_DEFAULT_LINES = 300;
const READ_MAX_LINES = 1000;
const GREP_MAX_MATCHES = 100;
const GREP_LINE_CHARS = 200;
const LIST_MAX = 500;

export interface ToolDef {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

export const READ_TOOLS: ToolDef[] = [
	{
		name: "read_file",
		description:
			"Read a text file of the worker's workspace, with line numbers. at=\"base\" reads it as it was when the session started (to see what the worker changed or removed).",
		parameters: {
			type: "object",
			properties: {
				path: {type: "string", description: "Path relative to the workspace root."},
				offset: {type: "integer", description: "First line to read, 1-based (default 1)."},
				limit: {type: "integer", description: `Number of lines (default ${READ_DEFAULT_LINES}, at most ${READ_MAX_LINES}).`},
				at: {type: "string", enum: ["current", "base"], description: "current (default) or base."},
			},
			required: ["path"],
		},
	},
	{
		name: "grep",
		description: "Search the workspace's files (tracked and new, not ignored) with an extended regular expression. Returns path:line:text.",
		parameters: {
			type: "object",
			properties: {
				pattern: {type: "string", description: "Extended regular expression."},
				glob: {type: "string", description: "Only files matching this glob, e.g. \"**/*.py\" or \"src/**\"."},
				ignoreCase: {type: "boolean"},
			},
			required: ["pattern"],
		},
	},
	{
		name: "list_files",
		description: "List the workspace's files (tracked and new, not ignored), optionally only those matching a glob.",
		parameters: {
			type: "object",
			properties: {glob: {type: "string", description: "e.g. \"tests/**\" or \"**/*port*\"."}},
		},
	},
	{
		name: "diff",
		description:
			"What the worker changed since the session started: the whole diff, one file's diff, or with stat=true only the list of changed files. New untracked files are shown in full.",
		parameters: {
			type: "object",
			properties: {
				path: {type: "string", description: "Only this file or directory."},
				stat: {type: "boolean", description: "Only the changed files and line counts."},
			},
		},
	},
];

export interface ToolEnv {
	cwd: string;
	/** Commit the session started on; read_file at=base and diff need it. */
	base?: string;
	redactPaths: string[];
	resultChars?: number;
}

export interface ToolOutput {
	text: string;
	isError: boolean;
}

const fail = (text: string): ToolOutput => ({text, isError: true});

function cap(text: string, max: number, hint = ""): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n… [cut at ${max} of ${text.length} chars${hint ? `; ${hint}` : ""}]`;
}

/** A workspace-relative path for `p`, or an error: outside cwd (after symlinks) or redacted. */
function confine(env: ToolEnv, p: unknown): {rel: string; abs: string} | {error: string} {
	if (typeof p !== "string" || !p.trim()) return {error: "path is required"};
	const root = safeReal(env.cwd) ?? resolve(env.cwd);
	const abs = resolve(root, p.trim());
	const real = safeReal(abs) ?? abs;
	const inside = (x: string) => x === root || x.startsWith(root + sep);
	if (!inside(abs) || !inside(real)) return {error: `refused: ${p} is outside the workspace`};
	const rel = relative(root, real) || ".";
	if (touchesRedactedPath("read", {path: rel}, env.redactPaths, root) || touchesRedactedPath("read", {path: abs}, env.redactPaths, root)) {
		return {error: `refused: ${p} matches redactPaths`};
	}
	return {rel, abs: real};
}

function safeReal(p: string): string | undefined {
	try {
		return realpathSync(p);
	} catch {
		return undefined;
	}
}

/** Drop output lines whose leading path is redacted (grep, list_files, diff --stat). */
function dropRedacted(env: ToolEnv, lines: string[], pathOf: (l: string) => string): string[] {
	return lines.filter((l) => {
		const p = pathOf(l);
		return !p || !touchesRedactedPath("read", {path: p}, env.redactPaths, env.cwd);
	});
}

const pathspec = (glob: unknown): string[] => (typeof glob === "string" && glob.trim() ? [`:(glob)${glob.trim().replace(/^\.?\//, "")}`] : []);

function excludes(env: ToolEnv): string[] {
	return env.redactPaths.filter((g) => !g.startsWith("~") && !isAbsolute(g)).map((g) => `:(exclude,glob)${g}`);
}

function readFile(env: ToolEnv, a: Record<string, any>): ToolOutput {
	const c = confine(env, a.path);
	if ("error" in c) return fail(c.error);
	let text: string | undefined;
	if (a.at === "base") {
		if (!env.base) return fail("no base commit (not a git repository)");
		text = git(env.cwd, ["show", `${env.base}:${c.rel}`], 4 * 1024 * 1024);
		if (text === undefined) return fail(`${c.rel} did not exist at the base commit`);
	} else {
		text = readText(c.abs);
		if (text === undefined) return fail(`cannot read ${c.rel} (missing, a directory, binary or over 512 KB)`);
	}
	const lines = text.split("\n");
	if (lines.length && lines[lines.length - 1] === "") lines.pop();
	const from = Math.max(1, Number.isInteger(a.offset) ? a.offset : 1);
	const n = Math.min(READ_MAX_LINES, Math.max(1, Number.isInteger(a.limit) ? a.limit : READ_DEFAULT_LINES));
	if (from > lines.length) return fail(`${c.rel} has ${lines.length} lines`);
	const max = env.resultChars ?? TOOL_RESULT_CHARS;
	const out: string[] = [`${c.rel}${a.at === "base" ? " (at base)" : ""}, ${lines.length} lines`];
	let used = out[0].length;
	let last = from - 1;
	for (let i = from - 1; i < Math.min(lines.length, from - 1 + n); i++) {
		const l = `${i + 1}\t${lines[i]}`;
		if (used + l.length + 1 > max && i > from - 1) break;
		out.push(l);
		used += l.length + 1;
		last = i + 1;
	}
	if (last < lines.length) out.push(`… [lines ${last + 1}-${lines.length} not shown; call again with offset=${last + 1}]`);
	return {text: redactText(cap(out.join("\n"), max + 200)), isError: false};
}

function grep(env: ToolEnv, a: Record<string, any>): ToolOutput {
	if (typeof a.pattern !== "string" || !a.pattern) return fail("pattern is required");
	const args = ["grep", "-n", "-I", "-E", "--untracked", "--no-color", ...(a.ignoreCase ? ["-i"] : []), "-e", a.pattern, "--", ...pathspec(a.glob), ...excludes(env)];
	const raw = git(env.cwd, args);
	if (raw === undefined || !raw.trim()) return {text: "no matches (or the pattern is not a valid extended regex)", isError: false};
	const all = dropRedacted(env, raw.split("\n").filter(Boolean), (l) => l.split(":")[0]);
	const shown = all.slice(0, GREP_MAX_MATCHES).map((l) => (l.length > GREP_LINE_CHARS ? `${l.slice(0, GREP_LINE_CHARS)}…` : l));
	const more = all.length > shown.length ? `\n… and ${all.length - shown.length} more matches; narrow the pattern or the glob` : "";
	return {text: redactText(cap(shown.join("\n") + more, env.resultChars ?? TOOL_RESULT_CHARS)), isError: false};
}

function listFiles(env: ToolEnv, a: Record<string, any>): ToolOutput {
	const raw = git(env.cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...pathspec(a.glob)]);
	if (raw === undefined) return fail("not a git repository");
	const all = dropRedacted(env, [...new Set(raw.split("\n").filter(Boolean))], (l) => l);
	if (!all.length) return {text: "no files", isError: false};
	const shown = all.slice(0, LIST_MAX);
	const more = all.length > shown.length ? `\n… and ${all.length - shown.length} more; narrow the glob` : "";
	return {text: cap(`${all.length} files\n${shown.join("\n")}${more}`, env.resultChars ?? TOOL_RESULT_CHARS), isError: false};
}

function diff(env: ToolEnv, a: Record<string, any>): ToolOutput {
	if (!env.base) return fail("no base commit (not a git repository)");
	let spec = [".", ...excludes(env)];
	let rel: string | undefined;
	if (a.path !== undefined && a.path !== "") {
		const c = confine(env, a.path);
		if ("error" in c) return fail(c.error);
		rel = c.rel;
		spec = [c.rel, ...excludes(env)];
	}
	const max = env.resultChars ?? TOOL_RESULT_CHARS;
	const untracked = dropRedacted(env, (git(env.cwd, ["ls-files", "--others", "--exclude-standard", "--", ...spec]) ?? "").split("\n").filter(Boolean), (l) => l).flatMap((f) => {
		const abs = resolveWorkspacePath(env.cwd, f, env.redactPaths);
		return abs ? [{file: f, abs}] : [];
	});
	if (a.stat) {
		const stat = git(env.cwd, ["diff", "--stat=200", env.base, "--", ...spec])?.trim() ?? "";
		const parts = [stat, untracked.length ? `New untracked files:\n${untracked.map((x) => x.file).join("\n")}` : ""].filter(Boolean);
		return {text: cap(parts.join("\n\n") || "no changes", max), isError: false};
	}
	const body = git(env.cwd, ["diff", "--no-color", "--no-ext-diff", env.base, "--", ...spec])?.trim() ?? "";
	const news = untracked.map(({file, abs}) => {
		const t = readText(abs);
		return t === undefined ? `+++ new file ${file} (binary or too large)` : `+++ new file ${file}\n${t}`;
	});
	const text = [body, ...news].filter(Boolean).join("\n\n");
	if (!text) return {text: rel ? `no changes in ${rel}` : "no changes", isError: false};
	return {text: redactText(cap(text, max, rel ? "read the file with read_file for the rest" : "call diff with path for one file, or stat=true")), isError: false};
}

const RUNNERS: Record<string, (env: ToolEnv, a: Record<string, any>) => ToolOutput> = {read_file: readFile, grep, list_files: listFiles, diff};

/** Run one tool call. Never throws. */
export function runReadTool(env: ToolEnv, name: string, args: unknown): ToolOutput {
	const run = RUNNERS[name];
	if (!run) return fail(`unknown tool ${name}; available: ${Object.keys(RUNNERS).join(", ")}`);
	const a = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, any>) : {};
	try {
		return run(env, a);
	} catch (e) {
		return fail(`tool failed: ${String((e as Error)?.message ?? e).slice(0, 300)}`);
	}
}

/** One-line label of a call for the audit log and the status card. */
export function toolCallLabel(name: string, args: unknown): string {
	const a = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const bits = Object.entries(a)
		.filter(([, v]) => v !== undefined && v !== "")
		.map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v.length > 80 ? `${v.slice(0, 80)}…` : v) : String(v)}`);
	return `${name}(${bits.join(", ")})`;
}
