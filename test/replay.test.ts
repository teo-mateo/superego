import {describe, expect, test} from "bun:test";

import {DEFAULTS} from "../src/config.ts";
import {conversationHash} from "../src/conversation.ts";
import {DIGEST_DEFAULTS} from "../src/digest.ts";
import type {ConvMessage} from "../src/conversation.ts";
import {branchFromJsonl, replay} from "../src/replay.ts";
import {rebuildState} from "../src/state.ts";

const D = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: [], cwd: "/proj"};
let id = 0;
const msg = (role: string, extra: Record<string, unknown>) => ({type: "message", id: `e${++id}`, message: {role, ...extra}});
const step = (i: number, cmd: string, out: string, isError = false) => [
	msg("assistant", {content: [{type: "toolCall", id: `c${i}`, name: "bash", arguments: {command: cmd}}]}),
	msg("toolResult", {toolCallId: `c${i}`, toolName: "bash", content: [{type: "text", text: out}], isError}),
];

function session() {
	return [
		msg("user", {content: [{type: "text", text: "Fix the parser"}]}),
		...step(1, "cat src/parser.ts", "code"),
		...step(2, "npm test", "FAIL parser.test.ts", true),
		...step(3, "npm test", "FAIL parser.test.ts", true),
		...step(4, "npm test", "FAIL parser.test.ts", true),
		msg("user", {content: "Also add a test"}),
		...step(5, "cat a", "ok"),
		...step(6, "cat b", "ok"),
		...step(7, "cat c", "ok"),
		...step(8, "cat d", "ok"),
		...step(9, "cat e", "ok"),
		...step(10, "cat f", "ok"),
		...step(11, "cat g", "ok"),
	] as any[];
}

describe("replay", () => {
	test("trigger-only: where reviews would fire, no overseer calls", async () => {
		const r = await replay(session(), DEFAULTS, D);
		expect(r.turns).toBe(11);
		expect(r.events.map((e) => [e.turn, e.trigger])).toEqual([
			[4, "repeat-call"],
			[10, "cadence"],
		]);
		expect(r.events[0].action).toBeUndefined();
	});

	test("with the overseer: the conversation grows like a live session, human prompts interleaved", async () => {
		const seen: ConvMessage[][] = [];
		const call = async (_s: string, m: ConvMessage[]) => {
			seen.push(m);
			return {text: '{"action":"steer","confidence":0.9,"reason":"loop","message":"Read parser.ts","notes":"n"}', ms: 1, costUsd: 0.001, usage: {input: 10, cacheRead: 5}};
		};
		const r = await replay(session(), DEFAULTS, D, {call});
		expect(seen.length).toBe(2);
		expect(seen[1].map((m) => m.role)).toEqual(["user", "user", "assistant", "user", "user"]);
		expect(seen[1][3].text).toBe("NEW INSTRUCTION FROM THE HUMAN (before turn 5):\nAlso add a test");
		expect(seen[1][4].text).toContain("turns 5–10");
		expect(r.events[0]).toMatchObject({turn: 4, action: "steer", wouldSteer: true, exchanges: 1, cacheRead: 5, requestTokens: 15});
		// The replayed conversation is what a live session would have stored: rebuilding from
		// the session plus the review entries it would have written gives the same hash.
		expect(r.state.conversation.length).toBe(6);
	});

	test("maxReviews caps overseer calls; later reviews are trigger-only", async () => {
		let n = 0;
		const call = async () => {
			n++;
			return {text: '{"action":"continue","confidence":0.9}', ms: 1, costUsd: 0};
		};
		const r = await replay(session(), DEFAULTS, D, {call, maxReviews: 1});
		expect(n).toBe(1);
		expect(r.events[1].action).toBeUndefined();
	});

	test("branchFromJsonl follows parentId from the last entry", () => {
		const lines = [
			{type: "session", id: "s"},
			{type: "message", id: "a", parentId: "s", message: {role: "user", content: "x"}},
			{type: "message", id: "b", parentId: "a", message: {role: "assistant", content: []}},
			{type: "message", id: "c", parentId: "a", message: {role: "assistant", content: [{type: "text", text: "other branch"}]}},
		];
		const b = branchFromJsonl(`${lines.map((l) => JSON.stringify(l)).join("\n")}\nnot json\n`);
		expect(b.map((e: any) => e.id)).toEqual(["s", "a", "c"]);
	});

	test("recorded live review entries rebuild to the conversation the replay grew", async () => {
		const call = async () => ({text: '{"action":"continue","confidence":0.9,"notes":"n"}', ms: 1, costUsd: 0});
		const entries = session();
		// Simulate what live superego writes: replay once, then splice review entries after their turns.
		const r = await replay(entries, DEFAULTS, D, {call});
		const reqs = r.state.conversation.filter((m) => m.role === "user" && m.text.startsWith("REVIEW"));
		const withReviews: any[] = [];
		let turn = 0;
		let k = 0;
		for (let i = 0; i < entries.length; i++) {
			withReviews.push(entries[i]);
			if (entries[i].message.role === "toolResult") {
				turn++;
				const ev = r.events.find((e) => e.turn === turn);
				if (ev) withReviews.push({type: "custom", customType: "superego", data: {kind: "review", turn, trigger: ev.trigger, action: "continue", steered: false, request: reqs[k++].text, reply: '{"action":"continue","confidence":0.9,"notes":"n"}'}});
			}
		}
		expect(conversationHash(rebuildState(withReviews, D).conversation)).toBe(conversationHash(r.state.conversation));
	});
});
