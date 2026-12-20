import {describe, expect, test} from "bun:test";

import {jsonCandidates, MESSAGE_CAP, parseVerdict, repairJson} from "../src/verdict.ts";

const steer = {action: "steer", problem: "looping", confidence: 0.9, reason: "loop on npm test", message: "Read src/parser.ts:88 first.", notes: "stuck on parser"};

describe("parseVerdict", () => {
	test("clean JSON", () => {
		expect(parseVerdict(JSON.stringify(steer))).toEqual({verdict: steer as never, ok: true});
	});

	test("fenced JSON with prose around it", () => {
		const p = parseVerdict(`Here is my verdict:\n\`\`\`json\n${JSON.stringify(steer, null, 2)}\n\`\`\`\nThanks.`);
		expect(p.ok).toBe(true);
		expect(p.verdict.action).toBe("steer");
	});

	test("case-insensitive keys and action, string and percent confidence", () => {
		const p = parseVerdict('{"Action":"CONTINUE","Confidence":"85","Reason":"fine","Notes":"n"}');
		expect(p.verdict).toEqual({action: "continue", problem: "", confidence: 0.85, reason: "fine", message: "", notes: "n"});
	});

	test("braces inside strings do not break extraction", () => {
		const p = parseVerdict('{"action":"steer","confidence":0.8,"message":"Fix the `{` in parse() first","notes":"x"}');
		expect(p.verdict.message).toBe("Fix the `{` in parse() first");
	});

	test("the last object with an action wins (schema echoed first)", () => {
		const p = parseVerdict('Schema: {"action":"continue | steer | abort"}\nAnswer: {"action":"continue","confidence":0.6,"reason":"ok","notes":"n"}');
		expect(p.ok).toBe(true);
		expect(p.verdict.confidence).toBe(0.6);
	});

	test("garbage, empty and unknown actions fail open to continue", () => {
		for (const t of ["", "   ", "I think it is fine.", "{not json}", '{"action":"panic","message":"x"}', "[1,2]"]) {
			const p = parseVerdict(t);
			expect(p.ok).toBe(false);
			expect(p.verdict.action).toBe("continue");
			expect(p.error).toBeTruthy();
		}
	});

	test("steer or abort without a message fails open", () => {
		expect(parseVerdict('{"action":"steer","confidence":0.95}')).toMatchObject({ok: false, error: "steer without a message", verdict: {action: "continue"}});
		expect(parseVerdict('{"action":"abort","confidence":0.95,"message":"  "}').ok).toBe(false);
	});

	test("previous notes survive an unusable reply or missing notes", () => {
		expect(parseVerdict("garbage", "old notes").verdict.notes).toBe("old notes");
		expect(parseVerdict('{"action":"continue","confidence":0.5}', "old notes").verdict.notes).toBe("old notes");
		expect(parseVerdict('{"action":"continue","notes":""}', "old notes").verdict.notes).toBe("");
	});

	test("confidence is clamped, junk confidence is 0", () => {
		expect(parseVerdict('{"action":"continue","confidence":7000}').verdict.confidence).toBe(1);
		expect(parseVerdict('{"action":"continue","confidence":-1}').verdict.confidence).toBe(0);
		expect(parseVerdict('{"action":"continue","confidence":"high"}').verdict.confidence).toBe(0);
	});

	test("message and notes are capped", () => {
		const p = parseVerdict(JSON.stringify({action: "steer", confidence: 1, message: "m".repeat(2000), notes: "n".repeat(2000)}));
		expect(p.verdict.message.length).toBe(MESSAGE_CAP);
		expect(p.verdict.notes.length).toBe(800);
	});
});

test("jsonCandidates finds nested and sibling objects", () => {
	expect(jsonCandidates('a {"x":{"y":1}} b {"z":"}"}')).toEqual(['{"x":{"y":1}}', '{"y":1}', '{"z":"}"}']);
});

describe("repair", () => {
	test("a key missing its opening quote (seen live with mistral-large-4)", () => {
		const raw = '{"action":"continue","confidence":0.9,"reason":"early exploration.",message":"","notes":"Goal: fix bugs."}';
		const p = parseVerdict(raw);
		expect(p.ok).toBe(true);
		expect(p.verdict).toMatchObject({action: "continue", confidence: 0.9, notes: "Goal: fix bugs."});
	});

	test("a key missing its closing quote", () => {
		expect(parseVerdict('{"action":"steer","confidence":0.8,"message:"Read a.ts"}').verdict.message).toBe("Read a.ts");
	});

	test("values are not touched", () => {
		expect(repairJson('{"action":"continue","notes":"the reason: x, message: y"}')).toBe('{"action":"continue","notes":"the reason: x, message: y"}');
	});
});

describe("problem", () => {
	test("normalised to a known category, unknown becomes empty", () => {
		expect(parseVerdict('{"action":"steer","problem":"Early Victory","confidence":0.9,"message":"m"}').verdict.problem).toBe("early-victory");
		expect(parseVerdict('{"action":"steer","problem":"wrong_belief","confidence":0.9,"message":"m"}').verdict.problem).toBe("wrong-belief");
		expect(parseVerdict('{"action":"steer","problem":"vibes","confidence":0.9,"message":"m"}').verdict.problem).toBe("");
	});
});
