import {describe, expect, test} from "bun:test";

import {conversationHash} from "../src/conversation.ts";
import {DIGEST_DEFAULTS, type DigestOptions} from "../src/digest.ts";
import {addHumanNote, addPrompt, applyEntry, compactConversation, type BranchEntry, CUSTOM_TYPE, goalText, newState, rebuildState, recordTurn, setGoal} from "../src/state.ts";

const D: DigestOptions = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: [], cwd: "/proj"};

describe("goal tracking", () => {
	test("first prompt is the base, later prompts are appended", () => {
		const s = newState();
		addPrompt(s, "Fix the parser");
		addPrompt(s, "  ");
		recordTurn(s, {content: [{type: "text", text: "ok"}]}, [], D);
		addPrompt(s, "Also add a test");
		expect(goalText(s)).toBe("Fix the parser\n\nLater instruction: Also add a test");
		expect(s.conversation).toEqual([
			{role: "user", text: "GOAL (from the human, at the start of the session):\nFix the parser"},
			{role: "user", text: "NEW INSTRUCTION FROM THE HUMAN (before turn 2):\nAlso add a test"},
		]);
	});

	test("oldest later prompts are dropped past the cap, base is kept", () => {
		const s = newState();
		addPrompt(s, "BASE");
		for (let i = 0; i < 10; i++) addPrompt(s, `later-${i}-${"x".repeat(50)}`);
		const g = goalText(s, 200);
		expect(g.length).toBeLessThanOrEqual(200);
		expect(g.startsWith("BASE")).toBe(true);
		expect(g).toContain("later-9");
		expect(g).not.toContain("later-0");
	});

	test("an oversized base is elided", () => {
		const s = newState();
		addPrompt(s, "y".repeat(10_000));
		expect(goalText(s, 4000).length).toBeLessThanOrEqual(4000);
	});

	test("setGoal replaces base and drops later prompts", () => {
		const s = newState();
		addPrompt(s, "a");
		addPrompt(s, "b");
		setGoal(s, "new goal");
		addPrompt(s, "c");
		expect(goalText(s)).toBe("new goal\n\nLater instruction: c");
		expect(s.conversation.map((m) => m.text.split("\n")[0])).toEqual([
			"GOAL (from the human, at the start of the session):",
			"NEW INSTRUCTION FROM THE HUMAN (before turn 1):",
			"THE HUMAN REPLACED THE GOAL (at turn 0):",
			"NEW INSTRUCTION FROM THE HUMAN (before turn 1):",
		]);
	});
});

describe("tell", () => {
	test("adds a message to the conversation, leaves the goal alone, and rebuilds the same", () => {
		const live = newState();
		addPrompt(live, "Fix the parser");
		recordTurn(live, {content: [{type: "text", text: "ok"}]}, [], D);
		addHumanNote(live, "  skip the docs  ");
		addHumanNote(live, "   ");
		expect(goalText(live)).toBe("Fix the parser");
		expect(live.conversation.at(-1)).toEqual({role: "user", text: "MESSAGE FROM THE HUMAN TO YOU, THE SUPERVISOR (at turn 1; the worker has not seen it):\nskip the docs"});
		expect(live.conversation.length).toBe(2);
		const rebuilt = rebuildState(
			[
				{type: "message", message: {role: "user", content: "Fix the parser"}},
				{type: "message", message: {role: "assistant", content: [{type: "text", text: "ok"}]}},
				{type: "custom", customType: CUSTOM_TYPE, data: {kind: "tell", text: "skip the docs"}},
			],
			D,
		);
		expect(rebuilt.conversation).toEqual(live.conversation);
	});
});

describe("compact", () => {
	const review = (turn: number, notes: string) => ({kind: "review" as const, turn, trigger: "cadence", action: "continue", steered: false, notes, request: `REQ-${turn}`, reply: `REPLY-${turn}`});
	const live = () => {
		const s = newState();
		addPrompt(s, "Fix the parser");
		for (let t = 1; t <= 3; t++) {
			recordTurn(s, {content: [{type: "text", text: `t${t}`}]}, [], D);
			applyEntry(s, review(t, `N${t}`));
		}
		addHumanNote(s, "ignore ci");
		return s;
	};

	test("keeps the summary, the last n exchanges and what came after them", () => {
		const s = live();
		compactConversation(s, 2);
		expect(s.conversation.map((m) => m.text.split("\n")[0])).toEqual([
			"THE HUMAN COMPACTED THIS CONVERSATION (at turn 3). Earlier reviews were dropped; what follows is what you keep.",
			"REQ-2",
			"REPLY-2",
			"REQ-3",
			"REPLY-3",
			"MESSAGE FROM THE HUMAN TO YOU, THE SUPERVISOR (at turn 3; the worker has not seen it):",
		]);
		expect(s.conversation[0].text).toContain("Fix the parser");
		expect(s.conversation[0].text).toContain("N3");
		expect(s.reviews).toBe(3);
	});

	test("keep 0 (reset) keeps only the summary and later human messages; keep past the start keeps all", () => {
		const a = live();
		compactConversation(a, 0);
		expect(a.conversation.length).toBe(2);
		const b = live();
		const n = b.conversation.length;
		compactConversation(b, 50);
		expect(b.conversation.length).toBe(n + 1);
		expect(b.conversation[1].text).toContain("GOAL (from the human");
	});

	test("rebuild reproduces a compacted conversation", () => {
		const s = live();
		compactConversation(s, 1);
		const branch: BranchEntry[] = [{type: "message", message: {role: "user", content: "Fix the parser"}}];
		for (let t = 1; t <= 3; t++) {
			branch.push({type: "message", message: {role: "assistant", content: [{type: "text", text: `t${t}`}]}});
			branch.push({type: "custom", customType: CUSTOM_TYPE, data: review(t, `N${t}`)});
		}
		branch.push({type: "custom", customType: CUSTOM_TYPE, data: {kind: "tell", text: "ignore ci"}});
		branch.push({type: "custom", customType: CUSTOM_TYPE, data: {kind: "compact", keep: 1}});
		expect(rebuildState(branch, D).conversation).toEqual(s.conversation);
	});
});

describe("recordTurn", () => {
	test("counts turns monotonically and keeps every digest pending until an exchange", () => {
		const s = newState();
		for (let i = 0; i < 5; i++) recordTurn(s, {content: [{type: "text", text: `t${i}`}]}, [], D);
		expect(s.turn).toBe(5);
		expect(s.pending.map((p) => p.turn)).toEqual([1, 2, 3, 4, 5]);
		expect(s.pending[4].digest).toContain("SAID: t4");
		applyEntry(s, {kind: "review", turn: 3, trigger: "cadence", action: "continue", steered: false, request: "REQ", reply: "REP"});
		expect(s.pending.map((p) => p.turn)).toEqual([4, 5]);
		expect(s.lastExchangeTurn).toBe(3);
		expect(s.conversation).toEqual([{role: "user", text: "REQ"}, {role: "assistant", text: "REP"}]);
	});

	test("a failed review adds no exchange and keeps the digests pending", () => {
		const s = newState();
		recordTurn(s, {content: [{type: "text", text: "a"}]}, [], D);
		applyEntry(s, {kind: "review", turn: 1, trigger: "cadence", action: "continue", steered: false, request: "REQ", error: "timeout"});
		expect(s.conversation).toEqual([]);
		expect(s.pending.length).toBe(1);
		expect(s.reviews).toBe(1);
	});
});

describe("applyEntry", () => {
	test("reviews update counters, notes, spend and last steer", () => {
		const s = newState();
		applyEntry(s, {kind: "review", turn: 6, trigger: "cadence", action: "continue", steered: false, notes: "n1", costUsd: 0.01});
		applyEntry(s, {kind: "review", turn: 9, trigger: "repeat-call", action: "steer", steered: true, message: "read parser.ts", notes: "n2", costUsd: 0.02});
		applyEntry(s, {kind: "review", turn: 12, trigger: "completion", action: "steer", steered: true, nudge: true, message: "finish part 2"});
		expect(s.reviews).toBe(3);
		expect(s.steers).toBe(1);
		expect(s.nudges).toBe(1);
		expect(s.notes).toBe("n2");
		expect(s.spendUsd).toBeCloseTo(0.03);
		expect(s.lastReviewTurn).toBe(12);
		expect(s.lastSteer).toEqual({text: "finish part 2", turn: 12});
	});
});

describe("rebuildState", () => {
	const msg = (role: string, extra: Record<string, unknown>): BranchEntry => ({type: "message", message: {role, ...extra}});
	const branch: BranchEntry[] = [
		msg("system", {content: ""}),
		msg("user", {content: "Fix the parser"}),
		msg("assistant", {content: [{type: "toolCall", id: "c1", name: "bash", arguments: {command: "npm test"}}]}),
		msg("toolResult", {toolCallId: "c1", toolName: "bash", content: [{type: "text", text: "FAIL"}], isError: true}),
		msg("assistant", {content: [{type: "toolCall", id: "c2", name: "read", arguments: {path: "src/parser.ts"}}]}),
		msg("toolResult", {toolCallId: "c2", toolName: "read", content: [{type: "text", text: "code"}], isError: false}),
		{type: "custom", customType: CUSTOM_TYPE, data: {kind: "review", turn: 2, trigger: "manual", action: "continue", steered: false, notes: "reading parser"}},
		{type: "custom", customType: "other-ext", data: {kind: "review", turn: 99}},
		{type: "custom_message", customType: CUSTOM_TYPE, data: undefined},
		msg("assistant", {content: [{type: "text", text: "Found it."}]}),
		msg("user", {content: [{type: "text", text: "Also add a test"}]}),
		msg("assistant", {content: [{type: "text", text: "Adding."}]}),
		msg("assistant", {content: [{type: "text", text: "Done."}]}),
	];

	test("rebuilds goal, counters, notes; old-style review entries add no exchange", () => {
		const s = rebuildState(branch, D);
		expect(goalText(s)).toBe("Fix the parser\n\nLater instruction: Also add a test");
		expect(s.turn).toBe(5);
		expect(s.reviews).toBe(1);
		expect(s.notes).toBe("reading parser");
		expect(s.lastExchangeTurn).toBe(0);
		expect(s.pending.length).toBe(5);
		expect(s.pending[2].digest).toBe("--- turn 3 ---\nSAID: Found it.");
		expect(s.conversation.map((m) => m.text)).toEqual([
			"GOAL (from the human, at the start of the session):\nFix the parser",
			"NEW INSTRUCTION FROM THE HUMAN (before turn 4):\nAlso add a test",
		]);
	});

	test("tool results attach to their assistant turn", () => {
		const s = rebuildState(branch.slice(0, 6), D);
		expect(s.pending[0].digest).toContain("RESULT bash ERROR: FAIL");
		expect(s.pending[1].digest).toContain("RESULT read: code");
	});

	test("live and rebuilt conversations are byte-identical", () => {
		// Drive a live state through prompts, turns, reviews (one failed), a goal replacement,
		// recording the branch entries pi would write, then rebuild from that branch.
		const live = newState();
		const b: BranchEntry[] = [];
		const prompt = (text: string) => {
			addPrompt(live, text);
			b.push(msg("user", {content: [{type: "text", text}]}));
		};
		const turn = (i: number) => {
			const a = msg("assistant", {content: [{type: "thinking", thinking: `think ${i}`}, {type: "toolCall", id: `c${i}`, name: "bash", arguments: {command: `ls ${i}`}}]});
			const r = msg("toolResult", {toolCallId: `c${i}`, toolName: "bash", content: [{type: "text", text: `out ${i}`}], isError: i % 3 === 0});
			recordTurn(live, a.message as never, [r.message as never], D);
			b.push(a, r);
		};
		const review = (reply: string | undefined, error?: string) => {
			const request = `REVIEW for turns ${live.pending.map((p) => p.turn).join(",")}\n${live.pending.map((p) => p.digest).join("\n\n")}`;
			const data = {kind: "review" as const, turn: live.turn, trigger: "cadence", action: "continue", steered: false, request, reply, error, costUsd: 0.001};
			applyEntry(live, data);
			b.push({type: "custom", customType: CUSTOM_TYPE, data});
		};
		prompt("Fix the parser");
		for (let i = 1; i <= 3; i++) turn(i);
		review('{"action":"continue","notes":"n1"}');
		turn(4);
		prompt("Also add a test");
		turn(5);
		review(undefined, "timeout");
		turn(6);
		review('not json at all');
		const goal = {kind: "goal" as const, text: "Only the parser"};
		setGoal(live, goal.text);
		b.push({type: "custom", customType: CUSTOM_TYPE, data: goal});
		turn(7);
		turn(8);

		const rebuilt = rebuildState(b, D);
		expect(rebuilt.conversation).toEqual(live.conversation);
		expect(conversationHash(rebuilt.conversation)).toBe(conversationHash(live.conversation));
		expect(rebuilt.pending).toEqual(live.pending);
		expect(rebuilt.lastExchangeTurn).toBe(6);
		expect(live.conversation.length).toBe(7);
		expect(live.conversation[3].text).toBe("NEW INSTRUCTION FROM THE HUMAN (before turn 5):\nAlso add a test");
		expect(live.conversation[4].text).toContain("turns 4,5,6");
		expect(live.conversation[6].text).toBe("THE HUMAN REPLACED THE GOAL (at turn 6):\nOnly the parser");
		expect(rebuilt.spendUsd).toBeCloseTo(live.spendUsd);
	});

	test("a goal entry overrides the prompts before it", () => {
		const s = rebuildState([...branch.slice(0, 3), {type: "custom", customType: CUSTOM_TYPE, data: {kind: "goal", text: "Only the parser"}}, msg("user", {content: "go"})], D);
		expect(goalText(s)).toBe("Only the parser\n\nLater instruction: go");
	});

	test("live recording and rebuild produce the same digests", () => {
		const live = newState();
		addPrompt(live, "Fix the parser");
		recordTurn(live, branch[2].message as never, [branch[3].message as never], D);
		recordTurn(live, branch[4].message as never, [branch[5].message as never], D);
		const rebuilt = rebuildState(branch.slice(0, 6), D);
		expect(rebuilt.pending).toEqual(live.pending);
		expect(rebuilt.turn).toBe(live.turn);
	});

	test("features and lastWriteTurn are rebuilt and match live recording", () => {
		const edit = msg("assistant", {content: [{type: "toolCall", id: "e", name: "edit", arguments: {path: "a.ts"}}]});
		const b = [...branch.slice(0, 6), edit, msg("toolResult", {toolCallId: "e", toolName: "edit", content: [], isError: false})];
		const s = rebuildState(b, D);
		expect(s.lastWriteTurn).toBe(3);
		expect(s.features.map((f) => f.turn)).toEqual([1, 2, 3]);
		expect(s.features[0]).toMatchObject({errored: true, calls: ['bash {"command":"npm test"}']});

		const live = newState();
		for (const [m, r] of [[b[2], b[3]], [b[4], b[5]], [b[6], b[7]]]) recordTurn(live, m.message as never, [r.message as never], D);
		expect(live.features).toEqual(s.features);
		expect(live.lastWriteTurn).toBe(3);
	});

	test("empty branch gives a fresh state", () => {
		expect(rebuildState([], D)).toEqual(newState());
	});
});
