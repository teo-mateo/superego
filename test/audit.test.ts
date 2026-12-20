import {expect, test} from "bun:test";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {type AuditBase, appendAudit, auditLine, tailAudit} from "../src/audit.ts";

const base = (session: string): AuditBase => ({session, cwd: "/proj", workerModel: "w", overseer: "o/m", mode: "watch"});

test("lines are appended with timestamp and base fields, and read back", () => {
	const path = join(fs.mkdtempSync(join(tmpdir(), "superego-audit-")), "nested", "audit.jsonl");
	const now = new Date("2026-11-14T12:00:00Z");
	expect(appendAudit(path, auditLine(base("s1"), {kind: "start", reason: "startup", warnings: []}, now))).toBe(true);
	expect(appendAudit(path, auditLine(base("s1"), {kind: "turn", turn: 1, digestChars: 10, pendingTurns: 1, pendingChars: 10, digest: "--- turn 1 ---"}, now))).toBe(true);
	expect(appendAudit(path, auditLine(base("s2"), {kind: "start", reason: "resume", warnings: []}, now))).toBe(true);
	fs.appendFileSync(path, "not json\n");

	const all = tailAudit(path, 10);
	expect(all.map((l) => l.kind)).toEqual(["start", "turn", "start"]);
	expect(all[0]).toMatchObject({t: "2026-11-14T12:00:00.000Z", session: "s1", overseer: "o/m", mode: "watch", reason: "startup"});

	expect(tailAudit(path, 1).map((l) => l.session)).toEqual(["s2"]);
	expect(tailAudit(path, 10, "s1").length).toBe(2);
});

test("missing log reads as empty, unwritable path returns false", () => {
	expect(tailAudit("/nonexistent/superego/audit.jsonl", 5)).toEqual([]);
	expect(appendAudit("/proc/superego-cannot-write/audit.jsonl", auditLine(base("s"), {kind: "start", reason: "x", warnings: []}))).toBe(false);
});
