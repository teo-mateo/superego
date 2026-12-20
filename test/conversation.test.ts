import {describe, expect, test} from "bun:test";

import {budgetChars, conversationChars, conversationHash, type ConvMessage, exchangeCount, fitRequest, HUMAN_ELIDE_CHARS} from "../src/conversation.ts";
import {goalMessage, promptMessage, type ReviewMessage, reviewMessage} from "../src/prompt.ts";

const digest = (n: number, size = 200) => `--- turn ${n} ---\nSAID: ${"x".repeat(size)}`;
const rev = (review: number, from: number, to: number, size = 200): ReviewMessage => ({
	review,
	fromTurn: from,
	turn: to,
	trigger: "cadence",
	fired: ["cadence"],
	steersGiven: 0,
	digests: Array.from({length: to - from + 1}, (_, i) => digest(from + i, size)),
});
const verdict = (n: number) => `{"action":"continue","confidence":0.9,"reason":"r${n}","message":"","notes":"n${n}"}`;

function history(): ConvMessage[] {
	return [
		{role: "user", text: goalMessage("G".repeat(5000))},
		{role: "user", text: reviewMessage(rev(1, 1, 3))},
		{role: "assistant", text: verdict(1)},
		{role: "user", text: promptMessage("also docs", 4)},
		{role: "user", text: reviewMessage(rev(2, 4, 6))},
		{role: "assistant", text: verdict(2)},
	];
}

describe("budget and hash", () => {
	test("budget in chars from the context window", () => {
		expect(budgetChars(100_000, 4096, "S".repeat(300))).toBe((100_000 - 4096 - 4096) * 3 - 300);
		expect(budgetChars(undefined, 4096, "")).toBe(Number.POSITIVE_INFINITY);
		expect(budgetChars(1000, 4096, "")).toBe(0);
	});

	test("hash is stable, order- and boundary-sensitive", () => {
		const a: ConvMessage[] = [{role: "user", text: "ab"}, {role: "assistant", text: "c"}];
		expect(conversationHash(a)).toBe(conversationHash(a.map((m) => ({...m}))));
		expect(conversationHash(a)).not.toBe(conversationHash([{role: "user", text: "a"}, {role: "assistant", text: "bc"}]));
		expect(conversationHash(a)).not.toBe(conversationHash([...a].reverse()));
		expect(conversationHash(a)).toHaveLength(16);
	});

	test("exchange count is the number of verdicts", () => {
		expect(exchangeCount(history())).toBe(2);
	});
});

describe("fitRequest", () => {
	test("under budget: history unchanged plus the new message", () => {
		const h = history();
		const f = fitRequest(h, rev(3, 7, 8), Number.POSITIVE_INFINITY);
		expect(f.shrunk).toBeUndefined();
		expect(f.messages.slice(0, -1)).toEqual(h);
		expect(f.messages.at(-1)).toEqual({role: "user", text: f.request});
		expect(f.request).toBe(reviewMessage(rev(3, 7, 8)));
	});

	test("step 1: oldest review bodies are omitted first, verdicts kept, input not mutated", () => {
		const h = history();
		const copy = JSON.stringify(h);
		const full = conversationChars([...h, {role: "user", text: reviewMessage(rev(3, 7, 8))}]);
		const f = fitRequest(h, rev(3, 7, 8), full - 100);
		expect(JSON.stringify(h)).toBe(copy);
		expect(f.shrunk).toMatchObject({oldReviews: 1, newDigests: 0, human: 0, overBudget: false});
		expect(f.messages[1].text).toContain("[digests of turns 1–3 omitted to fit the overseer's context window]");
		expect(f.messages[1].text.startsWith("REVIEW 1 · turns 1–3")).toBe(true);
		expect(f.messages[4].text).toContain("--- turn 4 ---");
		expect(f.messages[2].text).toBe(verdict(1));
		expect(f.request).toBe(reviewMessage(rev(3, 7, 8)));
		expect(conversationChars(f.messages)).toBeLessThanOrEqual(full - 100);
	});

	test("step 2: the new message keeps its newest digests", () => {
		const h = history();
		const big = rev(3, 7, 20, 2000);
		const f = fitRequest(h, big, 12_000);
		expect(f.shrunk!.oldReviews).toBe(2);
		expect(f.shrunk!.newDigests).toBeGreaterThan(0);
		const sent = f.messages.at(-1)!.text;
		expect(sent).toContain("--- turn 20 ---");
		expect(sent).not.toContain("--- turn 7 ---");
		expect(sent).toMatch(/\[digests of turns 7–\d+ omitted/);
		expect(f.request).toBe(reviewMessage(big));
	});

	test("step 3 and 4: human messages elided, then sent anyway", () => {
		const f = fitRequest(history(), rev(3, 7, 7), 10);
		expect(f.shrunk!.human).toBe(1);
		expect(f.messages[0].text.length).toBeLessThanOrEqual(HUMAN_ELIDE_CHARS);
		expect(f.shrunk!.overBudget).toBe(true);
		expect(f.messages.length).toBe(7);
	});

	test("deterministic", () => {
		expect(fitRequest(history(), rev(3, 7, 20, 2000), 12_000)).toEqual(fitRequest(history(), rev(3, 7, 20, 2000), 12_000));
	});
});
