// One finished turn -> one compact, redacted text block (PLAN.md §5.1). Pure.

import {homedir} from "node:os";
import {isAbsolute, resolve} from "node:path";

export interface DigestOptions {
	thinkingChars: number;
	saidChars: number;
	argsChars: number;
	/** Budget for the code an edit or write puts into a file (its new text). */
	codeChars: number;
	resultHead: number;
	resultTail: number;
	sendToolResults: boolean;
	redactPaths: string[];
	/** Base for relative paths in tool calls. */
	cwd: string;
}

export const DIGEST_DEFAULTS: Omit<DigestOptions, "cwd" | "redactPaths" | "sendToolResults"> = {
	thinkingChars: 1500,
	saidChars: 600,
	argsChars: 300,
	codeChars: 1500,
	resultHead: 300,
	resultTail: 300,
};

// Minimal structural types: the digest reads plain data, so tests need no pi.
export interface ContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
}
export interface TurnMessage {
	role?: string;
	content?: string | ContentBlock[];
	stopReason?: string;
	errorMessage?: string;
}
export interface ToolResult {
	toolCallId?: string;
	toolName?: string;
	content?: string | ContentBlock[];
	isError?: boolean;
}

/** Keep head and tail of `s` within `max` characters, marking what was dropped. */
export function elideMiddle(s: string, max: number): string {
	if (s.length <= max) return s;
	const marker = (n: number) => ` …[${n} chars elided]… `;
	const room = Math.max(0, max - marker(s.length).length);
	const head = Math.ceil(room / 2);
	const tail = Math.floor(room / 2);
	return s.slice(0, head) + marker(s.length - head - tail) + (tail ? s.slice(s.length - tail) : "");
}

function headTail(s: string, head: number, tail: number): string {
	return s.length <= head + tail + 40 ? s : `${s.slice(0, head)} …[${s.length - head - tail} chars elided]… ${s.slice(s.length - tail)}`;
}

const SECRET_PATTERNS: [RegExp, string][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
	[/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
	[/\bglpat-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
	[/\bAIza[0-9A-Za-z_-]{35}/g, "[redacted]"],
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted jwt]"],
	[/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]"],
	[/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@"],
	// NAME=value / NAME: value where NAME looks like a credential.
	[
		/^((?:[-+ ]|\d+\t|.*?:\d+:)?\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?|AUTH)[A-Za-z0-9_.-]*\s*[=:]\s*)(?!\[redacted)\S.*$/gim,
		"$1[redacted]",
	],
	// "api_key": "value" in JSON / YAML-ish text.
	[/("[A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|credential)[A-Za-z0-9_.-]*"\s*:\s*)"[^"]{4,}"/gi, '$1"[redacted]"'],
];

/** Mask common credential shapes. A mitigation, not a guarantee. */
export function redactText(s: string): string {
	let out = s;
	for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
	return out;
}

/** Glob -> RegExp: `**` any depth, `*` and `?` within one segment, leading `~/` = home. */
export function globToRegExp(glob: string, home = homedir()): RegExp {
	let g = glob.startsWith("~/") ? `${home}/${glob.slice(2)}` : glob;
	let re = "";
	let anchored = true;
	if (g.startsWith("**/")) {
		anchored = false;
		g = g.slice(3);
		re = "(?:^|/)";
	}
	for (let i = 0; i < g.length; i++) {
		const c = g[i];
		if (c === "*" && g[i + 1] === "*") {
			if (g[i + 2] === "/") {
				re += "(?:.*/)?";
				i += 2;
			} else {
				re += ".*";
				i += 1;
			}
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`${anchored ? "^" : ""}${re}$`);
}

const PATH_ARG_KEYS = ["path", "file_path", "filePath", "file", "filename", "paths", "files"];

/** Path-like strings a tool call touches: path arguments, plus every token of a shell command. */
export function pathsInCall(name: string | undefined, args: unknown): string[] {
	const out: string[] = [];
	if (args && typeof args === "object") {
		const a = args as Record<string, unknown>;
		for (const k of PATH_ARG_KEYS) {
			const v = a[k];
			if (typeof v === "string") out.push(v);
			else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
		}
		const cmd = a.command ?? a.cmd ?? a.script;
		if (typeof cmd === "string") {
			for (const tok of cmd.split(/[\s;|&<>()`'"=]+/)) if (tok) out.push(tok);
		}
	}
	return out;
}

export function touchesRedactedPath(name: string | undefined, args: unknown, globs: string[], cwd: string, home = homedir()): boolean {
	if (globs.length === 0) return false;
	const res = globs.map((g) => globToRegExp(g, home));
	for (const p of pathsInCall(name, args)) {
		const expanded = p === "~" ? home : p.startsWith("~/") ? `${home}/${p.slice(2)}` : p;
		const abs = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
		if (res.some((re) => re.test(p) || re.test(expanded) || re.test(abs))) return true;
	}
	return false;
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function textOf(content: string | ContentBlock[] | undefined): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b) => (b.type === "text" ? (b.text ?? "") : b.type === "image" ? "[image]" : "")).join("\n");
}

function argsText(args: unknown): string {
	try {
		return JSON.stringify(args ?? {});
	} catch {
		return String(args);
	}
}

/** An edit or write as path + the new text it puts in the file; undefined for other calls. */
export function codeOf(name: string | undefined, args: unknown, budget: number): string[] | undefined {
	if ((name !== "edit" && name !== "write") || !args || typeof args !== "object") return undefined;
	const a = args as Record<string, unknown>;
	const path = typeof a.path === "string" ? a.path : "?";
	if (name === "write") {
		if (typeof a.content !== "string") return undefined;
		return [`CALL write ${path} (${a.content.length} chars):`, indent(elideMiddle(redactText(a.content), budget))];
	}
	const edits = Array.isArray(a.edits) ? a.edits : typeof a.newText === "string" ? [{oldText: a.oldText, newText: a.newText}] : undefined;
	if (!edits) return undefined;
	const out = [`CALL edit ${path} (${edits.length} edit${edits.length === 1 ? "" : "s"}):`];
	const each = Math.max(200, Math.floor(budget / Math.max(1, edits.length)));
	edits.forEach((e: any, i: number) => {
		const oldLen = typeof e?.oldText === "string" ? e.oldText.length : 0;
		const newText = typeof e?.newText === "string" ? e.newText : "";
		out.push(`  [${i + 1}] replaces ${oldLen} chars with:`, indent(elideMiddle(redactText(newText), each)));
	});
	return out;
}

function indent(text: string): string {
	return text.split("\n").map((l) => `    | ${l}`).join("\n");
}

/** Render one finished turn. `n` is superego's own monotonic turn number, not pi's turnIndex. */
export function digestTurn(n: number, message: TurnMessage, toolResults: ToolResult[], opts: DigestOptions): string {
	const lines = [`--- turn ${n} ---`];
	const blocks = Array.isArray(message.content) ? message.content : [];

	const thinking = blocks
		.filter((b) => b.type === "thinking")
		.map((b) => b.thinking ?? "")
		.join("\n")
		.trim();
	if (thinking) lines.push(`THINKING: ${elideMiddle(redactText(thinking), opts.thinkingChars)}`);

	const said = (typeof message.content === "string" ? message.content : blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n")).trim();
	if (said) lines.push(`SAID: ${elideMiddle(redactText(said), opts.saidChars)}`);

	const calls = blocks.filter((b) => b.type === "toolCall");
	const redactedCalls = new Set<string>();
	for (const c of calls) {
		if (touchesRedactedPath(c.name, c.arguments, opts.redactPaths, opts.cwd) && c.id) redactedCalls.add(c.id);
		const redacted = touchesRedactedPath(c.name, c.arguments, opts.redactPaths, opts.cwd);
		const code = redacted ? undefined : codeOf(c.name, c.arguments, opts.codeChars);
		if (redacted && (c.name === "edit" || c.name === "write")) {
			const path = (c.arguments as any)?.path;
			lines.push(`CALL ${c.name} ${typeof path === "string" ? path : "?"} [content redacted: touches a redactPaths match]`);
		} else if (code) lines.push(...code);
		else lines.push(`CALL ${c.name ?? "?"} ${elideMiddle(oneLine(redactText(argsText(c.arguments))), opts.argsChars)}`);
	}

	for (const r of toolResults) {
		const name = r.toolName ?? "?";
		const err = r.isError ? " ERROR" : "";
		const body = textOf(r.content);
		if (!opts.sendToolResults) {
			lines.push(`RESULT ${name}${err} (${body.length} chars)`);
		} else if (r.toolCallId && redactedCalls.has(r.toolCallId)) {
			lines.push(`RESULT ${name}${err}: [redacted: touches a redactPaths match]`);
		} else {
			lines.push(`RESULT ${name}${err}: ${headTail(redactText(body).trim(), opts.resultHead, opts.resultTail)}`);
		}
	}

	if (message.stopReason === "error" || message.stopReason === "aborted") {
		lines.push(`STOP: ${message.stopReason}${message.errorMessage ? ` ${elideMiddle(oneLine(message.errorMessage), 300)}` : ""}`);
	}
	if (lines.length === 1) lines.push("(empty turn)");

	// Second pass: truncation can expose a pattern the first pass saw only in part.
	return redactText(lines.join("\n"));
}

/**
 * A turn digest cut to its skeleton: the header, each tool call on one line, and errors. Used for
 * old turns when the completion check also has the workspace diff (plan mode reviews only at the
 * end, so it would otherwise send every full digest of the session).
 */
export function compactDigest(digest: string, lineChars = 160): string {
	const out: string[] = [];
	for (const line of digest.split("\n")) {
		if (line.startsWith("--- turn ")) out.push(line);
		else if (line.startsWith("CALL ")) out.push(line.length > lineChars ? `${line.slice(0, lineChars - 1)}…` : line);
		else if (/^RESULT \S+ ERROR/.test(line)) out.push(line.length > lineChars ? `${line.slice(0, lineChars - 1)}…` : line);
	}
	return out.join("\n");
}
