// JSONL audit log (PLAN.md §7). One line per event; never throws into the caller.

import fs from "node:fs";
import {dirname} from "node:path";

import type {Mode} from "./config.ts";

export interface AuditBase {
	session: string;
	cwd: string;
	workerModel: string;
	overseer: string;
	mode: Mode;
}

export type AuditEvent =
	| {kind: "start"; reason: string; warnings: string[]; convHash?: string; exchanges?: number; pendingTurns?: number}
	| {kind: "mode"; from: Mode; to: Mode; why: string}
	| {kind: "compact"; keep: number; turn: number; fromMessages: number; toMessages: number; fromChars: number; toChars: number}
	/** Per-turn line. Written only when auditDigests is on; `digest` holds the text. */
	| {kind: "turn"; turn: number; digestChars: number; pendingTurns: number; pendingChars: number; digest: string}
	| {kind: "review"; [k: string]: unknown}
	| {kind: "chat"; [k: string]: unknown};

export type AuditLine = {t: string} & AuditBase & AuditEvent;

export function auditLine(base: AuditBase, ev: AuditEvent, now = new Date()): AuditLine {
	return {t: now.toISOString(), ...base, ...ev} as AuditLine;
}

/** Append one line. Returns false instead of throwing: auditing must never break the run. */
export function appendAudit(path: string, line: AuditLine): boolean {
	try {
		fs.mkdirSync(dirname(path), {recursive: true});
		fs.appendFileSync(path, `${JSON.stringify(line)}\n`);
		return true;
	} catch {
		return false;
	}
}

/** Last `n` parsed lines, optionally only for one session. Unparseable lines are skipped. */
export function tailAudit(path: string, n: number, session?: string): AuditLine[] {
	let text: string;
	try {
		text = fs.readFileSync(path, "utf8");
	} catch {
		return [];
	}
	const out: AuditLine[] = [];
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
		if (!lines[i]) continue;
		try {
			const l = JSON.parse(lines[i]) as AuditLine;
			if (!session || l.session === session) out.push(l);
		} catch {}
	}
	return out.reverse();
}
