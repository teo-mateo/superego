// Reads from the worker's workspace for the brief and the completion check: files the goal names,
// the repository file list, and the diff since the session started. Never writes. Every helper
// fails soft (returns nothing) so a non-git folder or a slow disk cannot break a session.

import {execFileSync} from "node:child_process";
import {lstatSync, readFileSync, realpathSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {isAbsolute, relative, resolve, sep} from "node:path";

import {type AttachedFile, MAX_REFERENCED, REFERENCED_CHARS} from "./brief.ts";
import {elideMiddle, redactText, touchesRedactedPath} from "./digest.ts";

const GIT_TIMEOUT_MS = 5000;
const MAX_FILE_BYTES = 512 * 1024;

export function git(cwd: string, args: string[], maxBuffer = 16 * 1024 * 1024): string | undefined {
	try {
		return execFileSync("git", args, {cwd, timeout: GIT_TIMEOUT_MS, maxBuffer, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]});
	} catch {
		return undefined;
	}
}

const redacted = (path: string, cwd: string, globs: string[]) => touchesRedactedPath("read", {path}, globs, cwd);

function safeReal(p: string): string | undefined {
	try {
		return realpathSync(p);
	} catch {
		return undefined;
	}
}

function outside(root: string, p: string): boolean {
	const rel = relative(root, p);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Git pathspec exclusions for redactPaths, expressed relative to the invocation cwd. */
export function gitExcludes(cwd: string, globs: string[]): string[] {
	if (!globs.length) return [];
	if (globs.every((g) => !g.startsWith("~") && !isAbsolute(g))) return globs.filter(Boolean).map((g) => `:(exclude,glob)${g}`);
	const rootLine = git(cwd, ["rev-parse", "--show-toplevel"])?.trim();
	if (!rootLine) return [];
	const repoRoot = safeReal(rootLine) ?? resolve(rootLine);
	const root = safeReal(cwd) ?? resolve(cwd);
	const home = safeReal(homedir()) ?? homedir();
	let files: string[] | undefined;
	const matchingFiles = (glob: string): string[] => {
		const all = (files ??= (git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "--full-name", "--", "."]) ?? "").split("\n").filter(Boolean));
		return all.flatMap((file) => {
			const abs = resolve(repoRoot, file);
			const rel = relative(root, abs);
			if (!touchesRedactedPath("read", {path: rel, file_path: abs}, [glob], root, home)) return [];
			return [`:(exclude,glob)${rel.split(sep).join("/") || "."}`];
		});
	};
	return globs.flatMap((glob) => {
		if (!glob) return [];
		if (!glob.startsWith("~") && !isAbsolute(glob)) return [`:(exclude,glob)${glob}`];
		const expanded = glob === "~" ? home : glob.startsWith("~/") ? `${home}/${glob.slice(2)}` : glob;
		const abs = isAbsolute(expanded) ? expanded : resolve(root, expanded);
		if (outside(repoRoot, abs)) return matchingFiles(glob);
		const rel = relative(root, abs);
		return [`:(exclude,glob)${rel.split(sep).join("/") || "."}`];
	});
}

function isSymlink(p: string): boolean {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

export type WorkspacePathResult =
	| {ok: true; rel: string; abs: string}
	| {ok: false; reason: "outside the workspace" | "matches redactPaths"; symlink: boolean};

export type UntrackedFile =
	| {file: string; abs: string; refusal?: never}
	| {file: string; refusal: string; abs?: never};

/** Resolve a file without following a link outside cwd or into a redacted target. */
export function resolveWorkspacePath(cwd: string, p: string, globs: string[]): WorkspacePathResult {
	const root = safeReal(cwd) ?? resolve(cwd);
	const abs = resolve(root, p);
	const real = safeReal(abs) ?? abs;
	const inside = (x: string) => x === root || x.startsWith(root + sep);
	const symlink = isSymlink(abs);
	if (!inside(abs) || !inside(real)) return {ok: false, reason: "outside the workspace", symlink};
	const rel = relative(root, real) || ".";
	if (redacted(p, root, globs) || redacted(rel, root, globs) || redacted(real, root, globs)) return {ok: false, reason: "matches redactPaths", symlink};
	return {ok: true, rel, abs: real};
}

/** Keep readable files and refused symlinks visible, but never read a refused target. */
export function resolveUntrackedFile(cwd: string, p: string, globs: string[]): UntrackedFile | undefined {
	const result = resolveWorkspacePath(cwd, p, globs);
	if (result.ok) return {file: p, abs: result.abs};
	return result.symlink ? {file: p, refusal: result.reason} : undefined;
}

export function untrackedFileLabel(file: UntrackedFile): string {
	return file.refusal ? `${file.file} (symlink, not read: ${file.refusal})` : file.file;
}

export function readText(abs: string): string | undefined {
	try {
		const st = statSync(abs);
		if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
		const text = readFileSync(abs, "utf8");
		return text.includes("\u0000") ? undefined : text;
	} catch {
		return undefined;
	}
}

/** Read the files a prompt names (existing regular text files, not redacted), within the budget. */
export function readReferenced(cwd: string, paths: readonly string[], globs: string[], budget = REFERENCED_CHARS): AttachedFile[] {
	const out: AttachedFile[] = [];
	let left = budget;
	for (const p of paths) {
		if (out.length >= MAX_REFERENCED || left <= 0) break;
		const expanded = p === "~" ? homedir() : p.startsWith("~/") ? `${homedir()}/${p.slice(2)}` : p;
		const abs = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
		if (redacted(p, cwd, globs)) continue;
		const text = readText(abs);
		if (text === undefined) continue;
		const clean = redactText(text);
		const truncated = clean.length > left;
		out.push({path: p, text: truncated ? elideMiddle(clean, left) : clean, truncated: truncated || undefined});
		left -= Math.min(clean.length, left);
	}
	return out;
}

/** Tracked files, redacted ones left out; empty outside a git repository. */
export function repoFiles(cwd: string, globs: string[], cap = 50_000): {files: string[]; total: number} {
	const all = (git(cwd, ["ls-files"]) ?? "").split("\n").filter((f) => f && !redacted(f, cwd, globs));
	return {files: all.slice(0, cap), total: all.length};
}

export function gitHead(cwd: string): string | undefined {
	const h = git(cwd, ["rev-parse", "HEAD"])?.trim();
	return h && /^[0-9a-f]{7,64}$/.test(h) ? h : undefined;
}

/**
 * What changed since `base`: `git diff --stat`, the diff of tracked files, then the content of
 * new untracked files, with refused links named but not read, cut to `cap` characters. Undefined when there is
 * nothing to show or git is unavailable.
 */
export function workingDiff(cwd: string, base: string, cap: number, globs: string[]): string | undefined {
	if (cap <= 0) return undefined;
	const exclude = gitExcludes(cwd, globs);
	const spec = ["--", ".", ...exclude];
	const stat = git(cwd, ["diff", "--stat", base, ...spec])?.trim() ?? "";
	const diff = git(cwd, ["diff", "--no-color", "--no-ext-diff", base, ...spec]) ?? "";
	const untracked = (git(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "").split("\n").flatMap((f) => {
		if (!f) return [];
		const file = resolveUntrackedFile(cwd, f, globs);
		return file ? [file] : [];
	});
	if (!stat && !diff.trim() && untracked.length === 0) return undefined;

	const parts: string[] = [];
	if (stat) parts.push(`git diff --stat ${base.slice(0, 12)}:\n${stat}`);
	if (untracked.length) parts.push(`New untracked files: ${untracked.map(untrackedFileLabel).join(", ")}`);
	let body = redactText(diff.trim());
	const head = parts.join("\n\n");
	let left = cap - head.length;
	const newFiles: string[] = [];
	for (const entry of untracked) {
		if (entry.refusal) {
			newFiles.push(`+++ new file ${untrackedFileLabel(entry)}`);
			continue;
		}
		const text = readText(entry.abs);
		if (text !== undefined) newFiles.push(`+++ new file ${entry.file}\n${redactText(text)}`);
	}
	const rest = newFiles.join("\n\n");
	// Tracked changes first; new files share what is left.
	if (body.length > left * 0.7 && rest) body = elideMiddle(body, Math.floor(left * 0.7));
	else if (body.length > left) body = elideMiddle(body, left);
	left -= body.length;
	const tail = rest ? elideMiddle(rest, Math.max(0, left)) : "";
	return [head, body, tail].filter(Boolean).join("\n\n");
}
