import {expect, test} from "bun:test";

import {steerBlock, verdictCard} from "../src/render.ts";
import type {EntryData} from "../src/state.ts";

const review = (p: Partial<Extract<EntryData, {kind: "review"}>>): EntryData => ({
	kind: "review",
	turn: 14,
	trigger: "repeat-call",
	action: "continue",
	steered: false,
	confidence: 0.8,
	reason: "making progress",
	notes: "parser fix underway",
	ms: 5400,
	costUsd: 0.0012,
	mode: "watch",
	...p,
});

const wouldSteer = review({action: "steer", confidence: 0.81, wouldSteer: true, message: "Read src/parser.ts:88 before rerunning tests"});

test("continue cards appear only with showVerdicts all", () => {
	expect(verdictCard(review({}), "steers", 0.7)).toBeUndefined();
	expect(verdictCard(review({}), "off", 0.7)).toBeUndefined();
	expect(verdictCard(review({}), "all", 0.7)?.head).toBe('◉ superego · repeat-call · continue · "making progress"');
});

test("watch-mode would-steer card shows the message the worker would have got", () => {
	const c = verdictCard(wouldSteer, "steers", 0.7)!;
	expect(c.head).toBe('◉ superego · repeat-call · would steer (0.81): "Read src/parser.ts:88 before rerunning tests"');
	expect(c.tone).toBe("warning");
	expect(c.body).toEqual([
		"reason: making progress",
		"message: Read src/parser.ts:88 before rerunning tests",
		"notes: parser fix underway",
		"turn 14 · mode watch · 5.4 s · $0.0012",
	]);
});

test("below-confidence steer is shown as not sent", () => {
	const c = verdictCard(review({action: "steer", confidence: 0.55, message: "maybe read x"}), "steers", 0.7)!;
	expect(c.head).toBe('◉ superego · repeat-call · steer not sent (0.55 < 0.70): "maybe read x"');
});

test("delivered steers have no card (the steer block shows them); other outcomes do", () => {
	expect(verdictCard(review({action: "steer", steered: true, message: "do x"}), "all", 0.7)).toBeUndefined();
	expect(verdictCard(review({action: "steer", taken: "duplicate", confidence: 0.9, message: "do x"}), "steers", 0.7)!.head).toContain("steer suppressed, same as the previous one");
	expect(verdictCard(review({action: "steer", taken: "cap", confidence: 0.9, message: "do x"}), "steers", 0.7)!.head).toContain("steer not sent, cap reached");
	expect(verdictCard(review({action: "abort", taken: "aborted", confidence: 0.9, reason: "rm -rf in progress"}), "steers", 0.7)!.tone).toBe("error");
	expect(verdictCard(review({action: "steer", wouldSteer: true, problem: "looping", confidence: 0.9, message: "m"}), "steers", 0.7)!.head).toContain("would steer [looping] (0.90)");
	expect(verdictCard(review({action: "steer", problem: "none", confidence: 0.9, message: "m"}), "steers", 0.7)!.head).toContain("not sent (no problem named)");
});

test("steer block", () => {
	const b = steerBlock("[superego] Edit pricing.py first.", {trigger: "repeat-call", problem: "looping", confidence: 0.86, reason: "same failure"});
	expect(b.head).toBe("superego → worker · repeat-call · looping · 0.86");
	expect(b.body).toEqual(["Edit pricing.py first.", "reason: same failure"]);
	expect(steerBlock("[superego] finish part 2", {nudge: true}).head).toBe("superego → worker (completion)");
});

test("errors show only with all", () => {
	const e = review({error: "timeout after 25000 ms"});
	expect(verdictCard(e, "steers", 0.7)).toBeUndefined();
	const c = verdictCard(e, "all", 0.7)!;
	expect(c.head).toBe("◉ superego · repeat-call · no verdict (timeout after 25000 ms)");
	expect(c.tone).toBe("error");
});

test("goal entries always show", () => {
	expect(verdictCard({kind: "goal", text: "Only fix the parser"}, "off", 0.7)).toEqual({head: "◉ superego · goal set", tone: "dim", body: ["Only fix the parser"]});
});

test("long messages are shortened in the head, kept in the body", () => {
	const long = "x".repeat(400);
	const c = verdictCard(review({action: "steer", wouldSteer: true, confidence: 0.9, message: long}), "steers", 0.7)!;
	expect(c.head.length).toBeLessThan(260);
	expect(c.body).toContain(`message: ${long}`);
});
