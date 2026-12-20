// The brief (plan mode, and steer mode unless `brief` is off): before the worker's first turn the
// overseer turns the goal into a checklist the worker gets as its first message. Pure.
//
// A small worker misses requirements far more often than it loops; a strong model writing the
// plan for a weaker one doing the edits is the arrangement with a track record (architect/editor,
// Minions). The exchange becomes part of the overseer conversation, so later reviews and the
// completion check judge against the same checklist.

import {jsonCandidates, NOTES_CAP, repairJson} from "./verdict.ts";
import {fenceTranscript} from "./prompt.ts";

export const BRIEF_CAP = 2500;
/** Files the goal names that are attached to the brief request. */
export const MAX_REFERENCED = 4;
export const REFERENCED_CHARS = 40_000;
export const REPO_FILES_CAP = 400;

export const BRIEF_PREFIX = "[superego] Brief from your supervisor, before you start:";

export const BRIEF_QUESTION = `This is not a review: the worker has not started yet. Write the worker a brief.
The worker is a smaller model. It follows instructions well, but it misreads or skips
requirements, misses edge cases, and breaks code next to what it edits.
The brief is:
1. A numbered checklist of every requirement in the goal and the files it names, each with the
   edge cases, limits and error cases it implies, in concrete terms.
2. Where the change probably goes: existing files, functions or tests you can see in the file
   list or the attached files. Name only what you can see; say "find where X is decided" otherwise.
3. Existing behaviour, functions and tests it must keep working (read them before editing them;
   never delete or rename a function that other code or tests use).
4. How to check it is done (the test command, if the goal gives one).
Plain text, terse, at most ${BRIEF_CAP} characters. Do not write the solution's code.
Reply with JSON only: {"brief":"the text for the worker","notes":"your requirement checklist for later reviews, each item [pending], at most ${NOTES_CAP} characters"}`;

export interface AttachedFile {
	path: string;
	text: string;
	/** The file was longer than what is attached. */
	truncated?: boolean;
}

/**
 * Paths a prompt names: tokens with a file extension or a slash (TASK.md, docs/spec.txt,
 * ./src/a.ts). The caller checks they exist inside cwd and are not redacted.
 */
export function referencedPaths(prompt: string): string[] {
	const out: string[] = [];
	const re = /(?:^|[\s"'`(\[<])((?:\.{1,2}\/|\/|~\/)?[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z][\w]{0,7})(?=$|[\s"'`)\]>,;:!?]|\.(?:\s|$))/g;
	for (const m of prompt.matchAll(re)) {
		const p = m[1].replace(/\.$/, "");
		if (/^\d+(\.\d+)+$/.test(p)) continue; // version numbers
		if (/^[\w-]+\.(com|org|net|io|ai|eu|ro)$/i.test(p)) continue; // bare domains
		if (!out.includes(p)) out.push(p);
		if (out.length >= MAX_REFERENCED * 2) break;
	}
	return out;
}

const STOP = new Set(["that", "this", "with", "from", "have", "must", "should", "what", "when", "where", "which", "their", "there", "they", "them", "then", "than", "into", "only", "also", "each", "every", "make", "does", "will", "would", "about", "after", "before", "today", "test", "tests", "file", "files", "code", "true", "false", "none", "read", "work", "until", "done"]);

/** Words of the goal worth matching against paths: 4+ letters, lowercased, also split on _ and -. */
export function goalTerms(text: string): Set<string> {
	const terms = new Set<string>();
	for (const w of text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []) {
		for (const part of [w, ...w.split(/[_-]/)]) if (part.length >= 4 && !STOP.has(part)) terms.add(part);
	}
	return terms;
}

/**
 * Pick up to \`cap\` paths for the brief: the ones whose path shares most words with the goal
 * first, the rest in repository order, then sorted so directories read together.
 */
export function rankFiles(all: readonly string[], text: string, cap = REPO_FILES_CAP): string[] {
	if (all.length <= cap) return [...all];
	const terms = goalTerms(text);
	const score = (p: string) => {
		const segs = new Set(p.toLowerCase().split(/[\/._-]+/));
		let n = 0;
		for (const t of terms) if (segs.has(t) || (t.length >= 6 && p.toLowerCase().includes(t))) n++;
		return n;
	};
	const scored = all.map((p, i) => ({p, i, s: score(p)}));
	scored.sort((a, b) => b.s - a.s || a.i - b.i);
	return scored.slice(0, cap).map((x) => x.p).sort();
}

export const BRIEF_TOOLS_NOTE =
	"You have read-only tools (list_files, grep, read_file). Before writing the brief, use them to find where the change goes and the existing functions, callers and tests it must keep working; name only what you have seen. Keep it to what you need, then reply with the JSON.";

export function briefRequest(files: readonly AttachedFile[], repoFiles: readonly string[], repoTotal = repoFiles.length, tools = false): string {
	const parts = ["BRIEF · before turn 1"];
	if (files.length) {
		parts.push(
			"FILES THE GOAL NAMES (read by superego, not by the worker):\n" +
				files.map((f) => `<file path="${f.path}"${f.truncated ? ' truncated="yes"' : ""}>\n${fenceTranscript(f.text)}\n</file>`).join("\n"),
		);
	}
	if (repoFiles.length) {
		const more = repoTotal > repoFiles.length ? `\n… and ${repoTotal - repoFiles.length} more` : "";
		parts.push(`FILES IN THE REPOSITORY (git ls-files, ${repoTotal}):\n${repoFiles.join("\n")}${more}`);
	}
	parts.push(`QUESTION: ${BRIEF_QUESTION}${tools ? `\n${BRIEF_TOOLS_NOTE}` : ""}`);
	return parts.join("\n\n");
}

export interface ParsedBrief {
	ok: boolean;
	brief: string;
	notes: string;
	error?: string;
}

/** The overseer's brief reply. Falls back to the raw text as the brief when it is not JSON. */
export function parseBrief(text: string): ParsedBrief {
	const raw = text.trim();
	if (!raw) return {ok: false, brief: "", notes: "", error: "empty reply"};
	for (const c of jsonCandidates(raw)) {
		for (const t of [c, repairJson(c)]) {
			try {
				const o = JSON.parse(t);
				if (o && typeof o === "object" && typeof o.brief === "string" && o.brief.trim()) {
					return {ok: true, brief: o.brief.trim().slice(0, BRIEF_CAP + 500), notes: typeof o.notes === "string" ? o.notes.slice(0, NOTES_CAP) : ""};
				}
			} catch {}
		}
	}
	// Not JSON: a plain-text brief is still a brief.
	if (raw.startsWith("{")) return {ok: false, brief: "", notes: "", error: "unparseable brief"};
	return {ok: true, brief: raw.slice(0, BRIEF_CAP + 500), notes: ""};
}

export function briefMessage(brief: string): string {
	return `${BRIEF_PREFIX}\n\n${brief.trim()}`;
}
