// The human chatting with the overseer: message, state, runChat, the panel's chat view.

import {describe, expect, test} from "bun:test";

import {DEFAULTS} from "../src/config.ts";
import {type ConvMessage, conversationHash, fitRequest} from "../src/conversation.ts";
import {DIGEST_DEFAULTS, type DigestOptions} from "../src/digest.ts";
import {PLAIN_KIT, SuperegoPanel} from "../src/panel.ts";
import {CHAT_DELIVER_MARK, chatAnswer, chatMessage, type ReviewMessage, SYSTEM_PROMPT} from "../src/prompt.ts";
import {verdictCard} from "../src/render.ts";
import {runChat, runReview} from "../src/review.ts";
import {addPrompt, applyEntry, CUSTOM_TYPE, newState, rebuildState, recordTurn, type State} from "../src/state.ts";

const D: DigestOptions = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: [], cwd: "/proj"};

function setup(turns = 3) {
	const s = newState();
	addPrompt(s, "Fix the parser");
	for (let i = 1; i <= turns; i++) recordTurn(s, {content: [{type: "text", text: `t${i}`}]}, [], D);
	return s;
}
const answer = (text: string, cost = 0.002) => async (_s: string, _m: ConvMessage[]) => ({text, ms: 5, costUsd: cost});

const msg = (over: Partial<ReviewMessage> = {}): ReviewMessage => ({
	review: 3,
	fromTurn: 4,
	turn: 6,
	trigger: "chat",
	fired: [],
	steersGiven: 1,
	digests: ["--- turn 4 ---\nSAID: a", "--- turn 5 ---\nSAID: b", "--- turn 6 ---\nSAID: c"],
	question: "Why did you not steer at turn 5?",
	...over,
});

describe("chat message", () => {
	test("CHAT header, the turns as evidence, then the human's words, then plain-text instructions", () => {
		const m = chatMessage(msg());
		expect(m.startsWith("CHAT 3 · turns 4–6 · current turn 6")).toBe(true);
		const transcript = m.indexOf("<worker_transcript>");
		const human = m.indexOf("THE HUMAN SAYS:\nWhy did you not steer at turn 5?");
		expect(transcript).toBeGreaterThan(0);
		expect(human).toBeGreaterThan(m.indexOf("</worker_transcript>"));
		expect(m).toContain("plain text, not JSON");
		expect(m).toContain(CHAT_DELIVER_MARK);
		expect(m).not.toContain("Reply with the JSON verdict only");
	});

	test("the system prompt says chat replies differ and chat can carry requests for the worker", () => {
		expect(SYSTEM_PROMPT).toContain("CHAT messages");
		expect(SYSTEM_PROMPT).toContain("MESSAGE FROM THE HUMAN TO\nYOU or a CHAT message");
	});

	test("chatAnswer strips the deliver mark", () => {
		expect(chatAnswer(`I will tell it to stop polling.\n${CHAT_DELIVER_MARK}`)).toEqual({answer: "I will tell it to stop polling.", deliver: true});
		expect(chatAnswer(" Looks fine. ")).toEqual({answer: "Looks fine.", deliver: false});
	});

	test("an old chat's transcript body is dropped to fit, the human's words stay", () => {
		const old = chatMessage(msg({digests: ["--- turn 4 ---\n" + "x".repeat(5000)]}));
		const history: ConvMessage[] = [
			{role: "user", text: "GOAL (from the human, at the start of the session):\nFix"},
			{role: "user", text: old},
			{role: "assistant", text: "Because it was still converging."},
		];
		const next = msg({review: 4, fromTurn: 7, turn: 7, digests: ["--- turn 7 ---\nSAID: d"], question: "ok"});
		const f = fitRequest(history, next, 2000, chatMessage);
		expect(f.shrunk?.oldReviews).toBe(1);
		expect(f.messages[1].text).toContain("[digests of turns 4–6 omitted");
		expect(f.messages[1].text).toContain("THE HUMAN SAYS:\nWhy did you not steer at turn 5?");
		expect(f.messages.at(-1)?.text.startsWith("CHAT 4 · turn 7")).toBe(true);
	});
});

describe("chat in state", () => {
	test("an answered chat is an exchange that consumes the pending turns, but not a review", async () => {
		const s = setup();
		const r = await runChat(s, DEFAULTS, {text: "  only steer on loops from now on  "}, answer("Understood: I will steer only on loops."));
		expect(r.answer).toBe("Understood: I will steer only on loops.");
		expect(r.data).toMatchObject({kind: "chat", turn: 3, text: "only steer on loops from now on", costUsd: 0.002});
		expect(r.data.deliver).toBeUndefined();
		expect(s.conversation.at(-2)?.text.startsWith("CHAT 1 · turns 1–3 · current turn 3")).toBe(true);
		expect(s.conversation.at(-1)).toEqual({role: "assistant", text: "Understood: I will steer only on loops."});
		expect(s.pending).toEqual([]);
		expect(s.lastExchangeTurn).toBe(3);
		expect(s.reviews).toBe(0);
		expect(s.lastReviewTurn).toBe(0);
		expect(s.spendUsd).toBeCloseTo(0.002);
		expect(s.chats).toEqual([r.data]);

		// The next review continues the numbering and starts after the chat.
		recordTurn(s, {content: [{type: "text", text: "t4"}]}, [], D);
		let seen: ConvMessage[] = [];
		await runReview(s, DEFAULTS, {trigger: "cadence", fired: ["cadence"], mode: "steer"}, async (_p, m) => {
			seen = m;
			return {text: '{"action":"continue","confidence":0.8,"reason":"ok","notes":"n"}', ms: 1, costUsd: 0};
		});
		expect(seen.at(-1)?.text.startsWith("REVIEW 2 · turn 4 · current turn 4")).toBe(true);
		expect(seen.some((m) => m.text.includes("only steer on loops from now on"))).toBe(true);
	});

	test("turns finished during a chat stay pending for the next review", async () => {
		const s = setup(1);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		let chatRequest = "";
		const chatting = runChat(s, DEFAULTS, {text: "hello"}, async (_p, m) => {
			chatRequest = m.at(-1)!.text;
			await gate;
			return {text: "Understood.", ms: 1, costUsd: 0};
		});
		recordTurn(s, {content: [{type: "text", text: "t2"}]}, [], D);
		release();
		const r = await chatting;
		expect(r.data.turn).toBe(1);
		expect(chatRequest).toContain("--- turn 1 ---");
		expect(chatRequest).not.toContain("--- turn 2 ---");
		expect(s.pending.map((p) => p.turn)).toEqual([2]);
		expect(s.lastExchangeTurn).toBe(1);

		const branch = [
			{type: "message", message: {role: "user", content: "Fix the parser"}},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "t1"}]}},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "t2"}]}},
			{type: "custom", customType: CUSTOM_TYPE, data: r.data},
		];
		const rebuilt = rebuildState(branch, D);
		expect(rebuilt.pending).toEqual(s.pending);
		expect(conversationHash(rebuilt.conversation)).toBe(conversationHash(s.conversation));

		let nextRequest = "";
		await runReview(s, DEFAULTS, {trigger: "cadence", fired: ["cadence"], mode: "watch"}, async (_p, m) => {
			nextRequest = m.at(-1)!.text;
			return {text: '{"action":"continue","confidence":0.8,"reason":"ok","notes":"n"}', ms: 1, costUsd: 0};
		});
		expect(nextRequest).toContain("--- turn 2 ---");
	});

	test("a failed chat is kept for the panel but adds no exchange; the turns wait for the next review", async () => {
		const s = setup();
		const r = await runChat(s, DEFAULTS, {text: "hello"}, async () => ({text: "", ms: 1, costUsd: 0, error: "timeout after 120000 ms"}));
		expect(r.answer).toBe("");
		expect(r.data.error).toBe("timeout after 120000 ms");
		expect(r.data.reply).toBeUndefined();
		expect(s.conversation.length).toBe(1);
		expect(s.pending.length).toBe(3);
		expect(s.chats.length).toBe(1);
	});

	test("the deliver mark is recorded", async () => {
		const s = setup();
		const r = await runChat(s, DEFAULTS, {text: "tell it to run the tests"}, answer(`I will ask it to run the tests.\n${CHAT_DELIVER_MARK}`));
		expect(r.data.deliver).toBe(true);
		expect(r.answer).toBe("I will ask it to run the tests.");
	});

	test("rebuild from the branch gives the same conversation and chats", async () => {
		const live = setup(2);
		const r = await runChat(live, DEFAULTS, {text: "how is it going?"}, answer("Two turns in, reading the parser."));
		recordTurn(live, {content: [{type: "text", text: "t3"}]}, [], D);
		const branch = [
			{type: "message", message: {role: "user", content: "Fix the parser"}},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "t1"}]}},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "t2"}]}},
			{type: "custom", customType: CUSTOM_TYPE, data: r.data},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "t3"}]}},
		];
		const rebuilt = rebuildState(branch, D);
		expect(conversationHash(rebuilt.conversation)).toBe(conversationHash(live.conversation));
		expect(rebuilt.pending).toEqual(live.pending);
		expect(rebuilt.chats.map((c) => c.text)).toEqual(["how is it going?"]);
		expect(rebuilt.spendUsd).toBeCloseTo(live.spendUsd);
	});

	test("the transcript card shows the question; the answer when expanded", () => {
		const card = verdictCard({kind: "chat", turn: 3, text: "why?", reply: `Because.\n${CHAT_DELIVER_MARK}`, deliver: true}, "steers", 0.7);
		expect(card?.head).toBe('◉ superego · chat: "why?" · passes it on at the next review');
		expect(card?.body).toEqual(["you: why?", "superego: Because."]);
		expect(verdictCard({kind: "chat", turn: 3, text: "why?", error: "aborted"}, "steers", 0.7)?.tone).toBe("error");
	});
});

const theme = {fg: (_c: string, t: string) => t, bold: (t: string) => t};

function chatPanel(state: State, opts: {pending?: {text: string; since: number}; busy?: number; rows?: number} = {}) {
	const calls: string[] = [];
	const src = {pending: opts.pending};
	const p = new SuperegoPanel(
		{
			state: () => state,
			mode: () => "steer",
			config: () => ({...DEFAULTS, model: "cloud/overseer"}),
			busySince: () => opts.busy,
			pausedFrom: () => undefined,
			rows: () => opts.rows ?? 40,
			now: () => 20_000,
			chatPending: () => src.pending,
		},
		theme,
		PLAIN_KIT,
		{
			review: () => calls.push("review"),
			cycleMode: () => calls.push("mode"),
			editGoal: () => calls.push("goal"),
			togglePause: () => calls.push("pause"),
			hide: () => calls.push("hide"),
			unfocus: () => calls.push("unfocus"),
			chat: (t: string) => calls.push(`chat:${t}`),
		},
	);
	return {p, calls, src};
}

describe("panel chat", () => {
	test("c opens the chat; letters type, enter sends and clears, esc goes back to the timeline", () => {
		const {p, calls} = chatPanel(setup());
		p.focused = true;
		p.handleInput("c");
		expect(p.chatIsOpen).toBe(true);
		let out = p.render(110).join("\n");
		expect(out).toContain("Chat");
		expect(out).toContain("The worker never sees the chat.");
		expect(out).toContain("⏎ send");
		for (const ch of "why r?") p.handleInput(ch);
		p.handleInput("\x7f");
		p.handleInput("m");
		// r, m, p and the rest go into the text field, not to the panel's actions.
		expect(calls).toEqual([]);
		expect(p.render(60).join("\n")).toContain("> why rm█");
		p.handleInput("\r");
		expect(calls).toEqual(["chat:why rm"]);
		out = p.render(60).join("\n");
		expect(out).toContain("> █");
		p.handleInput("\r");
		expect(calls).toEqual(["chat:why rm"]);
		p.handleInput("\x1b");
		expect(p.chatIsOpen).toBe(false);
		expect(p.render(60).join("\n")).toContain("Timeline");
		expect(calls).toEqual(["chat:why rm"]);
	});

	test("alt+s gives focus back from the chat; the chat stays open", () => {
		const {p, calls} = chatPanel(setup());
		p.focused = true;
		p.openChat();
		p.handleInput("\x1bs");
		expect(calls).toEqual(["unfocus"]);
		expect(p.chatIsOpen).toBe(true);
		p.focused = false;
		expect(p.render(60).join("\n")).toContain("alt+s: focus the panel to chat");
	});

	test("shows the exchanges, a pending message and errors; enter waits while one is pending", () => {
		const s = setup();
		applyEntry(s, {kind: "chat", turn: 3, text: "how is it going?", request: "CHAT 1 · …", reply: "Fine so far.\nIt read the parser."});
		applyEntry(s, {kind: "chat", turn: 3, text: "and now?", error: "timeout after 120000 ms"});
		applyEntry(s, {kind: "chat", turn: 3, text: "tell it to test", request: "CHAT 2 · …", reply: `Will do.\n${CHAT_DELIVER_MARK}`, deliver: true});
		const {p, calls, src} = chatPanel(s, {pending: {text: "anything else?", since: 8_000}});
		p.focused = true;
		p.openChat();
		const out = p.render(70).join("\n");
		expect(out).toContain("you how is it going?");
		expect(out).toContain("sg  Fine so far.");
		expect(out).toContain("    It read the parser.");
		expect(out).toContain("no answer: timeout after 120000 ms");
		expect(out).toContain("↪ passes it on to the worker at the next review");
		expect(out).not.toContain(CHAT_DELIVER_MARK);
		expect(out).toContain("you anything else?");
		expect(out).toContain("thinking… 12s");
		for (const ch of "next") p.handleInput(ch);
		p.handleInput("\r");
		expect(calls).toEqual([]);
		src.pending = undefined;
		p.handleInput("\r");
		expect(calls).toEqual(["chat:next"]);
	});

	test("a pending message waits for a running review", () => {
		const {p} = chatPanel(setup(), {pending: {text: "q", since: 19_000}, busy: 15_000});
		p.openChat();
		expect(p.render(60).join("\n")).toContain("waiting for the running review…");
	});

	test("long chats keep the newest lines and scroll up and back down", () => {
		const s = setup();
		for (let i = 0; i < 30; i++) applyEntry(s, {kind: "chat", turn: 3, text: `question ${i}`, request: `CHAT ${i}`, reply: `answer ${i}`});
		const {p} = chatPanel(s, {rows: 24});
		p.focused = true;
		p.openChat();
		const lines = () => p.render(60);
		expect(lines().length).toBeLessThanOrEqual(24);
		expect(lines().join("\n")).toContain("answer 29");
		expect(lines().join("\n")).toMatch(/↑ \d+ more lines/);
		p.handleInput("\x1b[5~");
		p.handleInput("\x1b[5~");
		expect(lines().join("\n")).not.toContain("answer 29");
		for (let i = 0; i < 10; i++) p.handleInput("\x1b[6~");
		expect(lines().join("\n")).toContain("answer 29");
	});
});
