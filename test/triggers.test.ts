import {describe, expect, test} from "bun:test";

import {DEFAULTS} from "../src/config.ts";
import {evaluateTriggers, normaliseError, similarity, TRIGGER_EXTRAS, type TriggerInput, type TurnFeatures, turnFeatures} from "../src/triggers.ts";

const O = {...DEFAULTS.triggers, ...TRIGGER_EXTRAS};

const f = (turn: number, p: Partial<TurnFeatures> = {}): TurnFeatures => ({turn, calls: [`read {"path":"f${turn}.ts"}`], errored: false, errors: [], thinking: "", wrote: false, ...p});

const input = (features: TurnFeatures[], p: Partial<TriggerInput> = {}): TriggerInput => ({
	turn: features.at(-1)?.turn ?? 0,
	features,
	lastReviewTurn: 0,
	lastWriteTurn: features.at(-1)?.turn ?? 0, // healthy by default: just wrote
	pressureReviewed: false,
	manual: false,
	...p,
});

const range = (a: number, b: number, p: (t: number) => Partial<TurnFeatures> = () => ({})) =>
	Array.from({length: b - a + 1}, (_, k) => f(a + k, p(a + k)));

describe("turnFeatures", () => {
	test("extracts calls with stable arg order, errors, thinking, writes", () => {
		const t = turnFeatures(
			3,
			{
				content: [
					{type: "thinking", thinking: "hmm"},
					{type: "toolCall", id: "a", name: "bash", arguments: {timeout: 10, command: "npm test"}},
					{type: "toolCall", id: "b", name: "edit", arguments: {path: "x.ts"}},
				],
			},
			[
				{toolCallId: "a", toolName: "bash", isError: true, content: [{type: "text", text: "Error at /src/a.ts:12 code 0x1f"}]},
				{toolCallId: "b", toolName: "edit", isError: false, content: [{type: "text", text: "ok"}]},
			],
		);
		expect(t.calls[0]).toBe('bash {"command":"npm test","timeout":10}');
		expect(t.errored).toBe(true);
		expect(t.errors).toEqual(["error at /…:# code #"]);
		expect(t.thinking).toBe("hmm");
		expect(t.wrote).toBe(true);
	});

	test("shell redirects and sed -i count as writes, reads do not", () => {
		const w = (command: string) => turnFeatures(1, {content: [{type: "toolCall", id: "a", name: "bash", arguments: {command}}]}, []).wrote;
		expect(w("echo hi > out.txt")).toBe(true);
		expect(w("sed -i 's/a/b/' x")).toBe(true);
		expect(w("cat x.ts 2>&1")).toBe(false);
		expect(w("grep -rn foo src")).toBe(false);
	});
});

describe("helpers", () => {
	test("normaliseError folds numbers and paths", () => {
		expect(normaliseError("FAIL /a/b.ts:12:3\n  expected 4")).toBe(normaliseError("FAIL /c/d.ts:99:1  expected 7"));
	});
	test("similarity", () => {
		const a = "I should run the tests again to see if the parser error is fixed now";
		expect(similarity(a, a)).toBe(1);
		expect(similarity(a, "completely different words about database migrations and schemas here")).toBe(0);
		expect(similarity("", a)).toBe(0);
	});
});

describe("evaluateTriggers", () => {
	test("healthy run: nothing fires before cadence", () => {
		for (let t = 1; t < 6; t++) expect(evaluateTriggers(input(range(1, t)), O).review).toBe(false);
	});

	test("cadence fires every N turns after the last review", () => {
		expect(evaluateTriggers(input(range(1, 6)), O)).toMatchObject({review: true, trigger: "cadence"});
		expect(evaluateTriggers(input(range(1, 10), {lastReviewTurn: 6}), O).review).toBe(false);
		expect(evaluateTriggers(input(range(1, 12), {lastReviewTurn: 6}), O).trigger).toBe("cadence");
	});

	test("repeat-call: same tool and args three times", () => {
		const loop = range(1, 3, () => ({calls: ['bash {"command":"npm test"}']}));
		expect(evaluateTriggers(input(loop), O).trigger).toBe("repeat-call");
	});

	test("repeat-call only counts turns after the last review", () => {
		const loop = range(1, 4, () => ({calls: ['bash {"command":"npm test"}']}));
		expect(evaluateTriggers(input(loop, {lastReviewTurn: 2}), O).review).toBe(false);
	});

	test("error-streak: three consecutive errored turns, with different errors", () => {
		const errs = range(1, 3, (t) => ({errored: true, errors: [`error ${"abc"[t - 1]}`]}));
		expect(evaluateTriggers(input(errs), O).trigger).toBe("error-streak");
		const broken = [...range(1, 2, () => ({errored: true})), f(3)];
		expect(evaluateTriggers(input(broken), O).review).toBe(false);
	});

	test("same-error: the same error three times, with varied commands and gaps", () => {
		const t = [f(1, {errored: true, errors: ["e: x"]}), f(2), f(3, {errored: true, errors: ["e: x"]}), f(4), f(5, {errored: true, errors: ["e: x"]})];
		expect(evaluateTriggers(input(t), O).trigger).toBe("same-error");
	});

	test("thinking-loop: near-identical thinking in three consecutive turns", () => {
		const th = "I need to check whether the parser handles the empty input case and then rerun the failing test to confirm the behaviour";
		const loop = range(1, 3, (t) => ({thinking: `${th} attempt`, calls: [`read {"n":${t}}`]}));
		expect(evaluateTriggers(input(loop), O).trigger).toBe("thinking-loop");
		const short = range(1, 3, () => ({thinking: "rerun tests"}));
		expect(evaluateTriggers(input(short), O).review).toBe(false);
	});

	test("no-progress: 15 turns without a write", () => {
		expect(evaluateTriggers(input(range(1, 15), {lastWriteTurn: 0}), O).trigger).toBe("no-progress");
		expect(evaluateTriggers(input(range(1, 15), {lastWriteTurn: 2}), O).trigger).not.toBe("no-progress");
	});

	test("context-pressure fires once above the threshold", () => {
		expect(evaluateTriggers(input(range(1, 2), {contextPercent: 85}), O).trigger).toBe("context-pressure");
		expect(evaluateTriggers(input(range(1, 2), {contextPercent: 85, pressureReviewed: true}), O).review).toBe(false);
		expect(evaluateTriggers(input(range(1, 2), {contextPercent: 50}), O).review).toBe(false);
	});

	test("post-steer fires N turns after a steer", () => {
		expect(evaluateTriggers(input(range(1, 7), {lastReviewTurn: 4, lastSteerTurn: 4}), O).trigger).toBe("post-steer");
		expect(evaluateTriggers(input(range(1, 6), {lastReviewTurn: 4, lastSteerTurn: 4}), O).review).toBe(false);
	});

	test("cooldown blocks everything except manual", () => {
		const loop = range(1, 6, () => ({calls: ['bash {"command":"x"}']}));
		const d = evaluateTriggers(input(loop, {lastReviewTurn: 5}), O);
		expect(d.review).toBe(false);
		const loop2 = range(1, 9, () => ({calls: ['bash {"command":"x"}']}));
		expect(evaluateTriggers(input(loop2, {lastReviewTurn: 8, manual: true}), O)).toMatchObject({review: true, trigger: "manual"});
	});

	test("cooledDown is reported when a trigger holds inside the cooldown", () => {
		const loop = range(1, 9, (t) => ({calls: ['bash {"command":"x"}'], turn: t}));
		const d = evaluateTriggers(input(loop, {lastReviewTurn: 8, contextPercent: 90}), O);
		expect(d).toMatchObject({review: false, cooledDown: true});
		expect(d.fired).toContain("context-pressure");
	});

	test("the first trigger in order is reported, all are listed", () => {
		const loop = range(1, 6, () => ({calls: ['bash {"command":"x"}'], errored: true, errors: ["e"]}));
		const d = evaluateTriggers(input(loop), O);
		expect(d.trigger).toBe("repeat-call");
		expect(d.fired).toEqual(["repeat-call", "same-error", "error-streak", "cadence"]);
	});
});
