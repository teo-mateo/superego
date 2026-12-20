import {describe, expect, test} from "bun:test";

import {decide, type PolicyInput, steerText} from "../src/policy.ts";

const base = (over: Partial<PolicyInput> = {}, v: Partial<PolicyInput["verdict"]> = {}): PolicyInput => ({
	mode: "steer",
	verdict: {action: "steer", problem: "looping", confidence: 0.9, reason: "same failure 5x", message: "Edit shop/pricing.py before rerunning tests.", notes: "", ...v},
	ok: true,
	completion: false,
	minConfidence: 0.7,
	maxSteers: 5,
	maxNudges: 2,
	allowAbort: false,
	steers: 0,
	nudges: 0,
	failedSteers: 0,
	...over,
});

describe("policy (PLAN.md §5.5, row by row)", () => {
	test("watch mode records only", () => {
		expect(decide(base({mode: "watch"})).taken).toBe("watch");
		expect(decide(base({mode: "watch"})).inject).toBeUndefined();
	});

	test("steer above confidence, under the cap: inject with prefix", () => {
		const d = decide(base());
		expect(d.taken).toBe("steered");
		expect(d.inject).toBe("[superego] Edit shop/pricing.py before rerunning tests.");
	});

	test("below confidence records only", () => {
		expect(decide(base({}, {confidence: 0.6})).taken).toBe("below-confidence");
	});

	test("problem none records only", () => {
		expect(decide(base({}, {problem: "none"})).taken).toBe("no-problem");
	});

	test("steer cap reached: notify, no injection", () => {
		const d = decide(base({steers: 5}));
		expect(d).toMatchObject({taken: "cap"});
		expect(d.notify?.level).toBe("warning");
	});

	test("abort not allowed: sent as a steer with a warning", () => {
		const d = decide(base({}, {action: "abort", confidence: 0.95}));
		expect(d).toMatchObject({taken: "abort-downgraded", inject: steerText("Edit shop/pricing.py before rerunning tests.")});
		expect(d.notify?.text).toContain("abort not allowed");
	});

	test("abort allowed and confident: abort and notify; not confident enough: steer", () => {
		expect(decide(base({allowAbort: true}, {action: "abort", confidence: 0.9}))).toMatchObject({taken: "aborted", abort: true});
		expect(decide(base({allowAbort: true}, {action: "abort", confidence: 0.8})).taken).toBe("abort-downgraded");
	});

	test("identical steer is suppressed; two in a row notify; a continue resets", () => {
		const msg = "Edit shop/pricing.py before rerunning tests.";
		const d1 = decide(base({lastSteerText: `  ${msg.toUpperCase()} `}));
		expect(d1).toMatchObject({taken: "duplicate", failedSteers: 1});
		expect(d1.inject).toBeUndefined();
		expect(d1.notify).toBeUndefined();
		const d2 = decide(base({lastSteerText: msg, failedSteers: 1}));
		expect(d2.failedSteers).toBe(2);
		expect(d2.notify?.text).toContain("not following steers");
		expect(decide(base({failedSteers: 2}, {action: "continue"})).failedSteers).toBe(0);
	});

	test("unusable verdicts and continue record only", () => {
		expect(decide(base({ok: false, failedSteers: 1})).taken).toBe("recorded");
		expect(decide(base({ok: false, failedSteers: 1})).failedSteers).toBe(1);
		expect(decide(base({}, {action: "continue"})).taken).toBe("recorded");
	});

	test("completion check: nudge under maxNudges, cap notifies", () => {
		expect(decide(base({completion: true}))).toMatchObject({taken: "nudged", nudge: true});
		expect(decide(base({completion: true, steers: 5}))).toMatchObject({taken: "nudged"});
		const capped = decide(base({completion: true, nudges: 2}));
		expect(capped).toMatchObject({taken: "nudge-cap"});
		expect(capped.notify?.text).toContain("nudge cap");
	});
});
