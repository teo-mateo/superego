import {describe, expect, test} from "bun:test";

import {DEFAULTS} from "../src/config.ts";
import type {ConvMessage} from "../src/conversation.ts";
import {DIGEST_DEFAULTS} from "../src/digest.ts";
import {markSteered, runReview} from "../src/review.ts";
import {addPrompt, newState, recordTurn} from "../src/state.ts";

const D = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: [], cwd: "/proj"};

function setup() {
	const s = newState();
	addPrompt(s, "Fix the parser");
	for (let i = 0; i < 3; i++) recordTurn(s, {content: [{type: "text", text: `t${i}`}]}, [], D);
	return s;
}
const reply = (o: Record<string, unknown>) => async (_s: string, _m: ConvMessage[]) => ({text: JSON.stringify(o), ms: 1, costUsd: 0.001});

describe("runReview", () => {
	test("a steer that names no problem is recorded but not actionable", async () => {
		const r = await runReview(setup(), DEFAULTS, {trigger: "cadence", fired: ["cadence"], mode: "watch"}, reply({action: "steer", problem: "none", confidence: 0.95, message: "m"}));
		expect(r.actionable).toBe(false);
		expect(r.data.wouldSteer).toBe(false);
	});

	test("a superego-request steer (relaying the human) is actionable", async () => {
		const r = await runReview(setup(), DEFAULTS, {trigger: "cadence", fired: ["cadence"], mode: "watch"}, reply({action: "steer", problem: "superego-request", confidence: 0.9, message: "State the goal first."}));
		expect(r.actionable).toBe(true);
		expect(r.data.problem).toBe("superego-request");
	});

	test("actionable steer above the bar; below the bar is not", async () => {
		const ok = await runReview(setup(), DEFAULTS, {trigger: "cadence", fired: [], mode: "watch"}, reply({action: "steer", problem: "looping", confidence: 0.9, message: "m"}));
		expect(ok.actionable).toBe(true);
		expect(ok.data.problem).toBe("looping");
		const low = await runReview(setup(), DEFAULTS, {trigger: "cadence", fired: [], mode: "watch"}, reply({action: "steer", problem: "looping", confidence: 0.5, message: "m"}));
		expect(low.actionable).toBe(false);
	});

	test("the next review tells the overseer whether its previous verdict was delivered", async () => {
		const s = setup();
		const first = await runReview(s, DEFAULTS, {trigger: "cadence", fired: [], mode: "watch"}, reply({action: "steer", problem: "looping", confidence: 0.9, message: "m"}));
		recordTurn(s, {content: [{type: "text", text: "next"}]}, [], D);
		let sent = "";
		await runReview(s, DEFAULTS, {trigger: "cadence", fired: [], mode: "watch"}, async (_p, m) => {
			sent = m.at(-1)!.text;
			return {text: '{"action":"continue","confidence":0.9}', ms: 1, costUsd: 0};
		});
		expect(sent).toContain("YOUR PREVIOUS VERDICT (turn 3): steer, NOT delivered");

		const s2 = setup();
		const r2 = await runReview(s2, DEFAULTS, {trigger: "cadence", fired: [], mode: "steer"}, reply({action: "steer", problem: "looping", confidence: 0.9, message: "m"}));
		markSteered(s2, r2.data);
		recordTurn(s2, {content: [{type: "text", text: "next"}]}, [], D);
		await runReview(s2, DEFAULTS, {trigger: "post-steer", fired: [], mode: "steer"}, async (_p, m) => {
			sent = m.at(-1)!.text;
			return {text: '{"action":"continue","confidence":0.9}', ms: 1, costUsd: 0};
		});
		expect(sent).toContain("steer, delivered to the worker");
		expect(sent).toContain("STEERS DELIVERED SO FAR: 1");
		expect(first.data.request).toContain("REVIEW 1");
	});
});
