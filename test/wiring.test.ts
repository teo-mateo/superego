// Wiring test: drives index.ts through a fake ExtensionAPI with scripted events. No pi, no network.

import {beforeEach, describe, expect, test} from "bun:test";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import superego from "../index.ts";
import {goalText} from "../src/state.ts";

type Handler = (event: any, ctx: any) => unknown;

function fakePi(flag?: string) {
	const handlers = new Map<string, Handler[]>();
	const flags = new Map<string, unknown>();
	const commands = new Map<string, any>();
	const shortcuts = new Map<string, any>();
	const appended: {customType: string; data: unknown}[] = [];
	const api = {
		on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
		registerFlag: (name: string) => flags.set(name, flag),
		registerCommand: (name: string, c: any) => commands.set(name, c),
		registerShortcut: (key: string, o: any) => shortcuts.set(key, o),
		registerEntryRenderer: () => {},
		appendEntry: (customType: string, data: unknown) => appended.push({customType, data}),
		getFlag: (name: string) => flags.get(name),
	};
	const emit = async (name: string, event: any, ctx: any) => {
		let last: unknown;
		for (const h of handlers.get(name) ?? []) last = await h(event, ctx);
		return last;
	};
	return {api, emit, handlers, commands, shortcuts, appended};
}

type Reply = string | {text?: string; stopReason?: string; cost?: number; throws?: string};

/** Fake pi context. `replies` scripts the overseer, one per review; the last one repeats. */
function fakeCtx(branch: any[] = [], replies: Reply[] = ['{"action":"continue","confidence":0.8,"reason":"ok","notes":"fine"}']) {
	const notes: {text: string; level: string}[] = [];
	const status: (string | undefined)[] = [];
	const requests: {systemPrompt: string; user: string; messages: any[]}[] = [];
	let n = 0;
	return {
		notes,
		status,
		requests,
		ctx: {
			hasUI: true,
			cwd: "/proj",
			model: {provider: "local", id: "worker"},
			ui: {
				notify: (text: string, level: string) => notes.push({text, level}),
				setStatus: (_k: string, t: string | undefined) => status.push(t),
			},
			sessionManager: {getSessionId: () => "sess-1", getBranch: () => branch},
			getContextUsage: () => ({percent: 10}),
			modelRegistry: {
				find: (p: string, id: string) => (`${p}/${id}` === "cloud/overseer" ? {p, id} : undefined),
				complete: async (_m: unknown, c: any) => {
					requests.push({systemPrompt: c.systemPrompt, user: c.messages.at(-1).content, messages: c.messages});
					const r = replies[Math.min(n++, replies.length - 1)];
					const o = typeof r === "string" ? {text: r} : r;
					if (o.throws) throw new Error(o.throws);
					return {content: o.text ? [{type: "text", text: o.text}] : [], stopReason: o.stopReason ?? "stop", usage: {input: 100, cacheRead: 300, output: 20, cost: {total: o.cost ?? 0.001}}};
				},
			},
		},
	};
}

const turn = (i: number, cmd: string, out: string, isError = false) => ({
	turnIndex: 0,
	outcome: "completed",
	message: {role: "assistant", content: [{type: "thinking", thinking: `try ${cmd}`}, {type: "toolCall", id: `c${i}`, name: "bash", arguments: {command: cmd}}]},
	toolResults: [{toolCallId: `c${i}`, toolName: "bash", content: [{type: "text", text: out}], isError}],
	entries: [],
});

let dir: string;
let auditPath: string;
const writeConfig = (cfg: Record<string, unknown>) => {
	fs.writeFileSync(join(dir, "superego.json"), JSON.stringify({auditPath, ...cfg}));
};

beforeEach(() => {
	dir = fs.mkdtempSync(join(tmpdir(), "superego-wiring-"));
	auditPath = join(dir, "audit.jsonl");
	process.env.SUPEREGO_CONFIG = join(dir, "superego.json");
	delete process.env.PI_SUPEREGO;
});

const auditLines = () => (fs.existsSync(auditPath) ? fs.readFileSync(auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

describe("wiring", () => {
	test("off by default: no audit, but the goal and turn digests are tracked", async () => {
		writeConfig({model: "cloud/overseer"});
		const {api, emit} = fakePi();
		const ext = await superego(api as any);
		const {ctx} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		await emit("message_end", {message: {role: "user", content: [{type: "text", text: "Fix the parser"}]}}, ctx);
		const r = await emit("turn_end", turn(1, "npm test", "FAIL"), ctx);
		expect(r).toBeUndefined();
		expect(ext.mode).toBe("off");
		expect(ext.state.turn).toBe(1);
		expect(ext.state.pending.length).toBe(1);
		expect(goalText(ext.state)).toBe("Fix the parser");
		expect(auditLines()).toEqual([]);
	});

	test("watch via flag: digests every turn and writes audit lines; quiet turns return nothing", async () => {
		writeConfig({model: "cloud/overseer", auditDigests: true});
		const {api, emit} = fakePi("watch");
		const ext = await superego(api as any);
		const {ctx} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		await emit("message_end", {message: {role: "user", content: [{type: "text", text: "Fix the parser"}]}}, ctx);
		for (let i = 1; i <= 3; i++) {
			expect(await emit("turn_end", turn(i, `cat f${i}.ts`, i === 3 ? "FAIL parser" : "ok", i === 3), ctx)).toBeUndefined();
		}
		expect(ext.mode).toBe("watch");
		expect(ext.state.turn).toBe(3);
		expect(ext.state.pending.length).toBe(3);

		const lines = auditLines();
		expect(lines.map((l) => l.kind)).toEqual(["start", "turn", "turn", "turn"]);
		expect(lines[0]).toMatchObject({session: "sess-1", cwd: "/proj", workerModel: "local/worker", overseer: "cloud/overseer", mode: "watch"});
		expect(lines[3].turn).toBe(3);
		expect(lines[3].digest).toContain("--- turn 3 ---");
		expect(lines[3].digest).toContain("RESULT bash ERROR: FAIL parser");
	});

	test("auditDigests off: no per-turn lines", async () => {
		writeConfig({model: "cloud/overseer"});
		const {api, emit} = fakePi("watch");
		await superego(api as any);
		const {ctx} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		await emit("turn_end", turn(1, "ls", "a"), ctx);
		expect(auditLines().map((l) => l.kind)).toEqual(["start"]);
	});

	test("env selects the mode; flag beats env", async () => {
		writeConfig({model: "cloud/overseer"});
		process.env.PI_SUPEREGO = "steer";
		const a = fakePi();
		const extA = await superego(a.api as any);
		await a.emit("session_start", {reason: "startup"}, fakeCtx().ctx);
		expect(extA.mode).toBe("steer");

		const b = fakePi("watch");
		const extB = await superego(b.api as any);
		await b.emit("session_start", {reason: "startup"}, fakeCtx().ctx);
		expect(extB.mode).toBe("watch");
	});

	test("no overseer model: warns and stays off", async () => {
		writeConfig({});
		const {api, emit} = fakePi("watch");
		const ext = await superego(api as any);
		const {ctx, notes} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		expect(ext.mode).toBe("off");
		expect(notes[0].level).toBe("warning");
		expect(notes[0].text).toContain("no overseer model");
	});

	test("overseer equal to worker warns once at start", async () => {
		writeConfig({model: "local/worker"});
		const {api, emit} = fakePi("watch");
		await superego(api as any);
		const {ctx, notes} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		expect(notes.map((n) => n.text).join()).toContain("same model as the worker");
	});

	test("resume rebuilds state from the branch, then keeps counting", async () => {
		writeConfig({model: "cloud/overseer"});
		const branch = [
			{type: "message", message: {role: "user", content: "Fix the parser"}},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "one"}]}},
			{type: "message", message: {role: "assistant", content: [{type: "text", text: "two"}]}},
			{type: "custom", customType: "superego", data: {kind: "review", turn: 2, trigger: "cadence", action: "continue", steered: false, notes: "ok so far"}},
		];
		const {api, emit} = fakePi("watch");
		const ext = await superego(api as any);
		const {ctx} = fakeCtx(branch);
		await emit("session_start", {reason: "resume"}, ctx);
		expect(ext.state.turn).toBe(2);
		expect(ext.state.notes).toBe("ok so far");
		expect(goalText(ext.state)).toBe("Fix the parser");
		await emit("turn_end", turn(3, "ls", "a"), ctx);
		expect(ext.state.turn).toBe(3);
		expect(ext.state.pending.at(-1)?.digest).toContain("--- turn 3 ---");
		expect(ext.state.pending.map((p) => p.turn)).toEqual([1, 2, 3]);
	});

	test("custom-message runs do not change the goal", async () => {
		writeConfig({model: "cloud/overseer"});
		const {api, emit} = fakePi("watch");
		const ext = await superego(api as any);
		const {ctx} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		await emit("message_end", {message: {role: "user", content: [{type: "text", text: "Fix the parser"}]}}, ctx);
		await emit("message_end", {message: {role: "custom", customType: "superego", content: "[superego] read parser.ts"}}, ctx);
		expect(goalText(ext.state)).toBe("Fix the parser");
	});
});

describe("reviews (watch mode)", () => {
	const quiet = (i: number) => turn(i, `cat f${i}.ts`, "ok");
	const start = async (cfg: Record<string, unknown>, replies?: Reply[], flag = "watch") => {
		writeConfig({model: "cloud/overseer", ...cfg});
		const p = fakePi(flag);
		const ext = await superego(p.api as any);
		const c = fakeCtx([], replies);
		await p.emit("session_start", {reason: "startup"}, c.ctx);
		await p.emit("message_end", {message: {role: "user", content: [{type: "text", text: "Fix the parser"}]}}, c.ctx);
		const run = (ev: any) => p.emit("turn_end", ev, c.ctx) as Promise<any>;
		const settle = (outcome = "completed") => p.emit("agent_before_settle", {outcome, entries: [], continue: false}, c.ctx) as Promise<any>;
		return {ext, run, settle, ...c};
	};

	test("cadence review records a custom entry; nothing is injected", async () => {
		const {ext, run, requests, status} = await start({});
		for (let i = 1; i <= 5; i++) expect(await run(quiet(i))).toBeUndefined();
		const r = await run(quiet(6));
		expect(r.continue).toBeUndefined();
		expect(r.entries.length).toBe(1);
		expect(r.entries[0]).toMatchObject({type: "custom", customType: "superego", data: {kind: "review", turn: 6, trigger: "cadence", action: "continue", steered: false, wouldSteer: false, notes: "fine"}});
		expect(r.entries.some((e: any) => e.type === "custom_message")).toBe(false);

		expect(requests.length).toBe(1);
		expect(requests[0].messages.map((m: any) => m.role)).toEqual(["user", "user"]);
		expect(requests[0].messages[0].content).toBe("GOAL (from the human, at the start of the session):\nFix the parser");
		expect(requests[0].user).toContain("REVIEW 1 \u00b7 turns 1\u20136 \u00b7 current turn 6");
		expect(requests[0].user).toContain("--- turn 1 ---");
		expect(requests[0].user).toContain("--- turn 6 ---");
		expect(r.entries[0].data.request).toBe(requests[0].user);
		expect(r.entries[0].data.reply).toBe('{"action":"continue","confidence":0.8,"reason":"ok","notes":"fine"}');
		expect(ext.state).toMatchObject({reviews: 1, lastReviewTurn: 6, notes: "fine"});
		expect(ext.state.spendUsd).toBeCloseTo(0.001);
		expect(status).toContain("◉ sg:watch 0r 0s $0.000 reviewing…");
		expect(status.at(-1)).toBe("◉ sg:watch 1r 0s $0.001");

		const rev = auditLines().find((l) => l.kind === "review");
		expect(rev).toMatchObject({turn: 6, trigger: "cadence", action: "continue", taken: "recorded", costUsd: 0.001});
		expect(rev.request).toBeUndefined();
		expect(rev).toMatchObject({pendingTurns: 6, exchanges: 1, requestTokens: 400, cacheHitRate: 0.75});
		expect(rev.convHash).toHaveLength(16);
		expect(rev.shrunk).toBeUndefined();
	});

	test("the conversation grows: each review resends earlier exchanges and only new digests", async () => {
		const one = '{"action":"continue","confidence":0.8,"notes":"NOTE-ONE"}';
		const {ext, run, requests} = await start({}, [one, '{"action":"continue","confidence":0.8,"notes":"NOTE-TWO"}']);
		for (let i = 1; i <= 8; i++) await run(quiet(i));
		await ext.command("goal Only the parser", {});
		for (let i = 9; i <= 12; i++) await run(quiet(i));
		expect(requests.length).toBe(2);
		const m = requests[1].messages;
		expect(m.map((x: any) => x.role)).toEqual(["user", "user", "assistant", "user", "user"]);
		expect(m[1].content).toBe(requests[0].user);
		expect(m[2].content).toEqual([{type: "text", text: one}]);
		expect(m[3].content).toBe("THE HUMAN REPLACED THE GOAL (at turn 8):\nOnly the parser");
		expect(requests[1].user).toContain("REVIEW 2 \u00b7 turns 7\u201312");
		expect(requests[1].user).not.toContain("--- turn 6 ---");
		expect(requests[1].user).toContain("--- turn 7 ---");
		expect(ext.state.notes).toBe("NOTE-TWO");
		expect(ext.state.conversation.length).toBe(6);
		expect(auditLines().filter((l) => l.kind === "review").map((l) => l.exchanges)).toEqual([1, 2]);
	});

	test("a failed review keeps its turns for the next one and adds no exchange", async () => {
		const {ext, run, requests} = await start({}, [{throws: "network down"}, '{"action":"continue","confidence":0.8,"notes":"n"}']);
		for (let i = 1; i <= 12; i++) await run(quiet(i));
		expect(requests.length).toBe(2);
		expect(requests[1].messages.length).toBe(2);
		expect(requests[1].user).toContain("REVIEW 1 \u00b7 turns 1\u201312");
		expect(ext.state.conversation.length).toBe(3);
	});

	test("live and rebuilt conversations match after real reviews", async () => {
		const {api, emit} = fakePi("watch");
		writeConfig({model: "cloud/overseer"});
		const ext = await superego(api as any);
		const branch: any[] = [];
		const {ctx} = fakeCtx(branch);
		await emit("session_start", {reason: "startup"}, ctx);
		const prompt = async (text: string) => {
			await emit("message_end", {message: {role: "user", content: [{type: "text", text: text}]}}, ctx);
			branch.push({type: "message", message: {role: "user", content: [{type: "text", text}]}});
		};
		const step = async (i: number) => {
			const ev = turn(i, `cat f${i}.ts`, "ok");
			branch.push({type: "message", message: ev.message}, ...ev.toolResults.map((r) => ({type: "message", message: {role: "toolResult", ...r}})));
			const r: any = await emit("turn_end", ev, ctx);
			if (r?.entries) branch.push(...r.entries);
		};
		await prompt("Fix the parser");
		for (let i = 1; i <= 7; i++) await step(i);
		await prompt("Also add a test");
		for (let i = 8; i <= 14; i++) await step(i);
		const live = structuredClone(ext.state.conversation);
		expect(live.length).toBe(6);
		await emit("session_tree", {}, ctx);
		expect(ext.state.conversation).toEqual(live);
		expect(ext.state.pending.map((p) => p.turn)).toEqual([13, 14]);
	});

	test("a steer verdict in watch mode is recorded as wouldSteer, never injected", async () => {
		const {ext, run} = await start({}, ['{"action":"steer","confidence":0.9,"reason":"loop","message":"Read src/parser.ts:88.","notes":"looping"}']);
		await run(turn(1, "npm test", "FAIL", true));
		await run(turn(2, "npm test", "FAIL", true));
		const r = await run(turn(3, "npm test", "FAIL", true));
		expect(r.entries[0].data).toMatchObject({trigger: "repeat-call", action: "steer", wouldSteer: true, steered: false, message: "Read src/parser.ts:88."});
		expect(r.entries.length).toBe(1);
		expect(ext.state.steers).toBe(0);
	});

	test("steer mode injects a [superego] message with continue, counts it and audits taken", async () => {
		const {ext, run} = await start({}, ['{"action":"steer","problem":"looping","confidence":0.95,"reason":"r","message":"Edit pricing.py","notes":""}'], "steer");
		for (let i = 1; i <= 5; i++) await run(quiet(i));
		const r = await run(quiet(6));
		expect(r.entries.map((e: any) => e.type)).toEqual(["custom", "custom_message"]);
		expect(r.entries[1].content).toBe("[superego] Edit pricing.py");
		expect(r.entries[1].details).toMatchObject({trigger: "cadence", problem: "looping", confidence: 0.95});
		expect(r.entries[0].data).toMatchObject({steered: true, taken: "steered"});
		expect(r.continue).toBe(true);
		expect(ext.state.steers).toBe(1);
		expect(auditLines().filter((l) => l.kind === "review").at(-1).taken).toBe("steered");
	});

	test("an identical steer is suppressed; the second suppression notifies once", async () => {
		const {run, notes} = await start({}, ['{"action":"steer","problem":"looping","confidence":0.95,"message":"Edit pricing.py","notes":""}'], "steer");
		const injected: number[] = [];
		for (let i = 1; i <= 40; i++) {
			const r = await run(quiet(i));
			if (r?.entries?.some((e: any) => e.type === "custom_message")) injected.push(i);
		}
		expect(injected.length).toBe(1);
		expect(notes.filter((n) => n.text.includes("not following steers")).length).toBe(1);
	});

	test("steer mode tells the worker where [superego] messages come from; watch mode does not", async () => {
		for (const [flag, expectNote] of [["steer", true], ["watch", false]] as const) {
			writeConfig({model: "cloud/overseer"});
			const p = fakePi(flag);
			await superego(p.api as any);
			const c = fakeCtx([]);
			await p.emit("session_start", {reason: "startup"}, c.ctx);
			const r: any = await p.emit("before_agent_start", {prompt: "x", systemPrompt: "BASE"}, c.ctx);
			expect(r?.systemPrompt?.includes("[superego]") ?? false).toBe(expectNote);
		}
	});

	test("completion check: an unmet goal is nudged with one continuation; the nudge cap holds", async () => {
		const unmet = '{"action":"steer","problem":"early-victory","confidence":0.9,"reason":"part 2 not done","message":"Part 2 (coupons) is not done yet.","notes":""}';
		const {ext, run, settle, requests, notes} = await start({triggers: {cadence: 100}}, [unmet], "steer");
		await run(quiet(1));
		const r = await settle();
		expect(r.continue).toBe(true);
		expect(r.entries.map((e: any) => e.type)).toEqual(["custom", "custom_message"]);
		expect(r.entries[0].data).toMatchObject({trigger: "completion", nudge: true, taken: "nudged"});
		expect(r.entries[1].details.nudge).toBe(true);
		expect(requests.at(-1).messages.at(-1).content).toContain("QUESTION: The worker has stopped");
		expect(await settle()).toBeUndefined(); // no new turn since the last check
		await run(quiet(2));
		expect((await settle()).continue).toBe(true);
		await run(quiet(3));
		const capped = await settle();
		expect(capped.continue).toBeUndefined();
		expect(capped.entries[0].data.taken).toBe("nudge-cap");
		expect(ext.state.nudges).toBe(2);
		expect(notes.filter((n) => n.text.includes("nudge cap")).length).toBe(1);
	});

	test("completion check: met goal, aborted or errored runs, and watch mode never continue", async () => {
		const met = await start({triggers: {cadence: 100}}, ['{"action":"continue","problem":"none","confidence":0.9,"notes":""}'], "steer");
		await met.run(quiet(1));
		expect((await met.settle()).continue).toBeUndefined();

		const unmet = '{"action":"steer","problem":"early-victory","confidence":0.9,"message":"not done","notes":""}';
		const ab = await start({triggers: {cadence: 100}}, [unmet], "steer");
		await ab.run(quiet(1));
		expect(await ab.settle("aborted")).toBeUndefined();
		expect(await ab.settle("error")).toBeUndefined();
		expect(ab.requests.length).toBe(0);

		const w = await start({triggers: {cadence: 100}}, [unmet]);
		await w.run(quiet(1));
		const r = await w.settle();
		expect(r.continue).toBeUndefined();
		expect(r.entries.map((e: any) => e.type)).toEqual(["custom"]);
		expect(r.entries[0].data.taken).toBe("watch");

		const off = await start({triggers: {cadence: 100}, completionCheck: false}, [unmet], "steer");
		await off.run(quiet(1));
		expect(await off.settle()).toBeUndefined();
	});

	test("watch mode never injects", async () => {
		const {run} = await start({}, ['{"action":"steer","problem":"looping","confidence":0.95,"message":"x","notes":""}']);
		for (let i = 1; i <= 5; i++) await run(quiet(i));
		const r = await run(quiet(6));
		expect(r.entries.map((e: any) => e.type)).toEqual(["custom"]);
		expect(r.entries[0].data.taken).toBe("watch");
		expect(r.continue).toBeUndefined();
	});

	test("below minConfidence a steer is not wouldSteer", async () => {
		const {run} = await start({}, ['{"action":"steer","confidence":0.5,"message":"maybe x","notes":""}']);
		for (let i = 1; i <= 5; i++) await run(quiet(i));
		expect((await run(quiet(6))).entries[0].data.wouldSteer).toBe(false);
	});

	test("overseer failures fail open, keep notes and are audited", async () => {
		const {ext, run} = await start({}, ['{"action":"continue","confidence":0.8,"notes":"KEEP"}', {throws: "network down"}, "not json at all", {stopReason: "length"}]);
		for (let i = 1; i <= 24; i++) await run(quiet(i));
		const revs = auditLines().filter((l) => l.kind === "review");
		expect(revs.map((l) => l.error ?? null)).toEqual([null, "network down", "no JSON verdict found", "hit maxTokens (8192) before answering"]);
		expect(revs.every((l) => l.action === "continue")).toBe(true);
		expect(revs[2].raw).toBe("not json at all");
		expect(ext.state.notes).toBe("KEEP");
		expect(ext.state.reviews).toBe(4);
	});

	test("manual review fires on the next turn, inside the cooldown", async () => {
		const {ext, run} = await start({});
		for (let i = 1; i <= 6; i++) await run(quiet(i));
		ext.requestReview();
		const r = await run(quiet(7));
		expect(r.entries[0].data.trigger).toBe("manual");
		expect(await run(quiet(8))).toBeUndefined();
	});

	test("spend cap stops reviews and notifies once", async () => {
		const {ext, run, notes, requests, status} = await start({maxSpendUsd: 0.0015}, [{text: '{"action":"continue","confidence":1,"notes":""}', cost: 0.001}]);
		for (let i = 1; i <= 30; i++) await run(quiet(i));
		expect(requests.length).toBe(2);
		expect(ext.state.spendUsd).toBeCloseTo(0.002);
		expect(notes.filter((n) => n.text.includes("spend cap")).length).toBe(1);
		expect(status.at(-1)).toContain("spend cap");
	});

	test("auditDigests puts the full request in the review line", async () => {
		const {run} = await start({auditDigests: true});
		for (let i = 1; i <= 6; i++) await run(quiet(i));
		expect(auditLines().find((l) => l.kind === "review").request).toContain("<worker_transcript>");
	});

	test("status is hidden when off", async () => {
		writeConfig({model: "cloud/overseer"});
		const p = fakePi();
		await superego(p.api as any);
		const c = fakeCtx();
		await p.emit("session_start", {reason: "startup"}, c.ctx);
		expect(c.status).toEqual([undefined]);
	});

	test("reviews survive resume: counters and notes come back from the entries", async () => {
		const {run} = await start({}, ['{"action":"continue","confidence":0.8,"notes":"RESUMED"}']);
		const entries: any[] = [{type: "message", message: {role: "user", content: "Fix the parser"}}];
		for (let i = 1; i <= 6; i++) {
			const ev = quiet(i);
			entries.push({type: "message", message: ev.message}, ...ev.toolResults.map((m: any) => ({type: "message", message: m})));
			const r = await run(ev);
			if (r) entries.push(...r.entries);
		}
		const p = fakePi("watch");
		const ext2 = await superego(p.api as any);
		await p.emit("session_start", {reason: "resume"}, fakeCtx(entries).ctx);
		expect(ext2.state).toMatchObject({turn: 6, reviews: 1, lastReviewTurn: 6, notes: "RESUMED"});
	});
});

describe("/superego command", () => {
	const setup = async (cfg: Record<string, unknown> = {model: "cloud/overseer"}, flag?: string, replies?: Reply[]) => {
		writeConfig(cfg);
		const p = fakePi(flag);
		const ext = await superego(p.api as any);
		const c = fakeCtx([], replies);
		await p.emit("session_start", {reason: "startup"}, c.ctx);
		await p.emit("message_end", {message: {role: "user", content: [{type: "text", text: "Fix the parser"}]}}, c.ctx);
		return {ext, p, ...c};
	};

	test("registered with completions", async () => {
		const {p} = await setup();
		const cmd = p.commands.get("superego");
		expect(cmd.getArgumentCompletions("w").map((i: any) => i.value)).toEqual(["watch", "why"]);
		expect(cmd.getArgumentCompletions("zzz")).toBeNull();
	});

	test("status summary", async () => {
		const {ext, ctx} = await setup();
		const out = await ext.command("", ctx);
		expect(out).toContain("superego: off");
		expect(out).toContain("overseer: cloud/overseer");
	});

	test("mode switch on and off, audited, refused without a model", async () => {
		const {ext, ctx, status} = await setup();
		expect(await ext.command("watch", ctx)).toBe("superego: off → watch");
		expect(ext.mode).toBe("watch");
		expect(status.at(-1)).toContain("sg:watch");
		expect(await ext.command("off", ctx)).toBe("superego: watch → off");
		expect(status.at(-1)).toBeUndefined();
		expect(auditLines().filter((l) => l.kind === "mode").map((l) => `${l.from}>${l.to}`)).toEqual(["off>watch", "watch>off"]);

		const none = await setup({});
		expect(await none.ext.command("watch", none.ctx)).toContain("no overseer model configured");
		expect(none.ext.mode).toBe("off");
	});

	test("model: validated against the registry and saved", async () => {
		const {ext, ctx} = await setup({});
		expect(await ext.command("model nope", ctx)).toBe("superego: model must be provider/model-id");
		expect(await ext.command("model other/model", ctx)).toBe("superego: model not found: other/model");
		expect(await ext.command("model cloud/overseer", ctx)).toBe("superego: overseer set to cloud/overseer (saved)");
		expect(JSON.parse(fs.readFileSync(join(dir, "superego.json"), "utf8")).model).toBe("cloud/overseer");
		expect(await ext.command("watch", ctx)).toBe("superego: off → watch");
	});

	const availableModels = [
		{provider: "cloud", id: "overseer", name: "Current overseer"},
		{provider: "cloud", id: "other", name: "Other overseer"},
	];
	const useTuiModels = (ctx: any) => {
		ctx.mode = "tui";
		ctx.modelRegistry.getAvailable = async () => availableModels;
		ctx.modelRegistry.find = (provider: string, id: string) =>
			availableModels.some((m) => m.provider === provider && m.id === id) ? {provider, id} : undefined;
	};

	test("model: no argument opens the TUI picklist and saves the choice", async () => {
		const {ext, ctx} = await setup({model: "cloud/overseer"});
		useTuiModels(ctx);
		let customCalls = 0;
		let customFactory: any;
		ctx.ui.custom = async (factory: any) => {
			customCalls++;
			customFactory = factory;
			return "cloud/other";
		};
		expect(await ext.command("model", ctx)).toBe("superego: overseer set to cloud/other (saved)");
		expect(customCalls).toBe(1);
		expect(typeof customFactory).toBe("function");
		expect(ext.config.model).toBe("cloud/other");
		expect(JSON.parse(fs.readFileSync(join(dir, "superego.json"), "utf8")).model).toBe("cloud/other");
	});

	test("model: cancelling the TUI picklist changes nothing", async () => {
		const {ext, ctx} = await setup({model: "cloud/overseer"});
		useTuiModels(ctx);
		const before = fs.readFileSync(join(dir, "superego.json"), "utf8");
		ctx.ui.custom = async () => undefined;
		expect(await ext.command("model", ctx)).toBe("superego: overseer is cloud/overseer");
		expect(ext.config.model).toBe("cloud/overseer");
		expect(fs.readFileSync(join(dir, "superego.json"), "utf8")).toBe(before);
	});

	test("model: print and RPC keep the text answer without opening a picklist", async () => {
		for (const mode of ["print", "rpc"]) {
			const {ext, ctx} = await setup({model: "cloud/overseer"});
			useTuiModels(ctx);
			ctx.mode = mode;
			ctx.modelRegistry.getAvailable = () => {
				throw new Error("registry should not be read without a TUI");
			};
			ctx.ui.custom = () => {
				throw new Error("picklist should not open without a TUI");
			};
			expect(await ext.command("model", ctx)).toBe("superego: overseer is cloud/overseer");
		}
	});

	test("model: an unparseable config is preserved and reported", async () => {
		const {ext, ctx} = await setup({});
		const path = join(dir, "superego.json");
		const broken = "{not json";
		fs.writeFileSync(path, broken);
		const answer = await ext.command("model cloud/overseer", ctx);
		expect(answer).toContain("cloud/overseer");
		expect(answer).toContain("not saved");
		expect(ext.config.model).toBe("cloud/overseer");
		expect(fs.readFileSync(path, "utf8")).toBe(broken);
	});

	test("goal: show, replace, persisted as an entry", async () => {
		const {ext, ctx, p} = await setup();
		expect(await ext.command("goal", ctx)).toBe("superego goal:\nFix the parser");
		expect(await ext.command("goal Only fix parse() in src/parser.ts", ctx)).toBe("superego: goal replaced");
		expect(goalText(ext.state)).toBe("Only fix parse() in src/parser.ts");
		expect(p.appended).toEqual([{customType: "superego", data: {kind: "goal", text: "Only fix parse() in src/parser.ts"}}]);
	});

	test("review: refused when off, otherwise fires at the next boundary", async () => {
		const {ext, ctx, p} = await setup({model: "cloud/overseer"}, "watch");
		const off = await setup();
		expect(await off.ext.command("review", off.ctx)).toContain("superego is off");
		expect(await ext.command("review", ctx)).toBe("superego: review at the next turn boundary");
		const r: any = await p.emit("turn_end", turn(1, "ls", "a"), ctx);
		expect(r.entries[0].data.trigger).toBe("manual");
	});

	test("tell: reaches the overseer before the next review, persisted, goal unchanged", async () => {
		const {ext, ctx, p, requests} = await setup({model: "cloud/overseer"}, "watch");
		expect(await ext.command("tell", ctx)).toContain("usage");
		await p.emit("turn_end", turn(1, "ls", "a"), ctx);
		expect(await ext.command("tell  the flaky test in ci.yml is known, ignore it ", ctx)).toBe("superego: message sent; the overseer reads it at the next turn boundary");
		expect(goalText(ext.state)).toBe("Fix the parser");
		expect(p.appended).toEqual([{customType: "superego", data: {kind: "tell", text: "the flaky test in ci.yml is known, ignore it"}}]);
		const r: any = await p.emit("turn_end", turn(2, "ls", "b"), ctx);
		expect(r.entries[0].data.trigger).toBe("manual");
		expect(requests[0].messages.map((m: any) => m.content.split?.("\n")[0])).toEqual([
			"GOAL (from the human, at the start of the session):",
			"MESSAGE FROM THE HUMAN TO YOU, THE SUPERVISOR (at turn 1; the worker has not seen it):",
			expect.stringContaining("REVIEW 1"),
		]);
		const off = await setup();
		expect(await off.ext.command("tell hi", off.ctx)).toContain("superego is off");
	});

	test("chat: answered now, persisted, audited; a deliver answer makes the next boundary review", async () => {
		const verdict = '{"action":"steer","problem":"superego-request","confidence":0.9,"reason":"human asked","message":"Run the tests before you finish."}';
		const {ext, ctx, p, requests} = await setup({model: "cloud/overseer"}, "watch", [
			"So far it reads the parser; nothing to flag.",
			"I will ask it to run the tests.\n[deliver at next review]",
			verdict,
		]);
		await p.emit("turn_end", turn(1, "ls", "a"), ctx);
		expect(await ext.command("chat  how is it going? ", ctx)).toBe("superego: So far it reads the parser; nothing to flag.");
		expect(requests[0].user).toContain("CHAT 1 · turn 1 · current turn 1");
		expect(requests[0].user).toContain("THE HUMAN SAYS:\nhow is it going?");
		expect(p.appended.at(-1)).toMatchObject({customType: "superego", data: {kind: "chat", turn: 1, text: "how is it going?", reply: "So far it reads the parser; nothing to flag."}});
		expect(auditLines().at(-1)).toMatchObject({kind: "chat", turn: 1, pendingTurns: 1, deliver: false});
		expect(ext.state.reviews).toBe(0);
		expect(ext.state.pending).toEqual([]);

		expect(await ext.command("chat tell it to run the tests", ctx)).toBe("superego: I will ask it to run the tests.");
		const r: any = await p.emit("turn_end", turn(2, "ls", "b"), ctx);
		expect(r.entries[0].data.trigger).toBe("manual");
		expect(requests[2].user.startsWith("REVIEW 3 · turn 2 · current turn 2")).toBe(true);
		const text = (m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text).join(""));
		expect(requests[2].messages.map((m: any) => text(m).split("\n")[0])).toEqual([
			"GOAL (from the human, at the start of the session):",
			"CHAT 1 · turn 1 · current turn 1",
			"So far it reads the parser; nothing to flag.",
			"CHAT 2 · no new turns · current turn 1",
			"I will ask it to run the tests.",
			"REVIEW 3 · turn 2 · current turn 2",
		]);
		// The overseer sees its own answer as given, mark included, so the request stays cache-stable.
		expect(text(requests[2].messages[4])).toContain("[deliver at next review]");
	});

	test("chat: refused without a model or past the spend cap; usage without a UI", async () => {
		const none = await setup({});
		expect(await none.ext.command("chat hi", none.ctx)).toBe("superego: no answer (no overseer model configured (/superego model <provider/model-id>))");
		const capped = await setup({model: "cloud/overseer", maxSpendUsd: 0.001}, undefined, ["Fine."]);
		expect(await capped.ext.command("chat hi", capped.ctx)).toBe("superego: Fine.");
		expect(await capped.ext.command("chat again", capped.ctx)).toBe("superego: no answer (spend cap $0.001 reached)");
		expect(capped.requests.length).toBe(1);
		const headless = await setup();
		headless.ctx.hasUI = false;
		expect(await headless.ext.command("chat", headless.ctx)).toContain("usage");
	});

	test("compact and reset: shrink the overseer conversation, persisted, audited; next review builds on it", async () => {
		const {ext, ctx, p, requests} = await setup({model: "cloud/overseer"}, "watch");
		expect(await ext.command("compact x", ctx)).toContain("usage");
		for (let i = 1; i <= 18; i++) await p.emit("turn_end", turn(i, `cat f${i}`, "ok"), ctx);
		expect(ext.state.reviews).toBe(3);
		expect(await ext.command("compact 1", ctx)).toMatch(/^superego: overseer context compacted, kept the last 1 review: 7 → 3 messages/);
		expect(p.appended.at(-1)).toEqual({customType: "superego", data: {kind: "compact", keep: 1}});
		expect(auditLines().at(-1)).toMatchObject({kind: "compact", keep: 1, turn: 18, fromMessages: 7, toMessages: 3});
		for (let i = 19; i <= 24; i++) await p.emit("turn_end", turn(i, `cat f${i}`, "ok"), ctx);
		expect(requests.at(-1)!.messages.length).toBe(4);
		expect(requests.at(-1)!.messages[0].content).toContain("THE HUMAN COMPACTED THIS CONVERSATION (at turn 18)");
		expect(await ext.command("reset", ctx)).toMatch(/reset to goal and checklist: 5 → 1 messages/);
		expect(ext.state.reviews).toBe(4);
	});

	test("why: lists this session's reviews", async () => {
		const {ext, ctx, p} = await setup({model: "cloud/overseer"}, "watch");
		expect(await ext.command("why", ctx)).toBe("superego: no reviews in this session yet.");
		for (let i = 1; i <= 6; i++) await p.emit("turn_end", turn(i, `cat f${i}`, "ok"), ctx);
		expect(await ext.command("why 3", ctx)).toBe("turn 6 · cadence · continue 0.80 · ok");
	});

	test("unknown subcommand", async () => {
		const {ext, ctx} = await setup();
		expect(await ext.command("dance", ctx)).toContain('unknown subcommand "dance"');
	});
});

describe("panel and pause", () => {
	function withOverlay(ctx: any) {
		const shown: {comp?: any; options?: any; renders: number} = {renders: 0};
		const h = {hidden: false, focused: false};
		const handle = {
			setHidden: (v: boolean) => (h.hidden = v),
			isHidden: () => h.hidden,
			focus: () => (h.focused = true),
			unfocus: () => (h.focused = false),
			isFocused: () => h.focused,
			hide: () => {},
		};
		ctx.ui.custom = (factory: any, options: any) => {
			const theme = {fg: (_c: string, t: string) => t, bold: (t: string) => t};
			shown.comp = factory({terminal: {rows: 30}, requestRender: () => shown.renders++}, theme, {}, () => {});
			shown.options = options;
			options.onHandle(handle);
			return new Promise(() => {});
		};
		return {shown, h};
	}

	test("/superego panel opens a non-capturing overlay on the right; the shortcut focuses and unfocuses it; esc hides", async () => {
		writeConfig({model: "cloud/overseer"});
		const {api, emit, shortcuts} = fakePi("steer");
		const ext = await superego(api as any);
		const {ctx} = fakeCtx();
		const {shown, h} = withOverlay(ctx);
		await emit("session_start", {reason: "startup"}, ctx);
		expect(await ext.command("panel", ctx)).toContain("panel shown");
		expect(shown.options.overlay).toBe(true);
		expect(shown.options.overlayOptions).toMatchObject({anchor: "top-right", width: "40%", nonCapturing: true});
		expect(h.focused).toBe(false);
		expect(shown.comp.render(50).join("\n")).toContain("superego · steer · cloud/overseer");

		const sc = shortcuts.get("alt+s");
		await sc.handler(ctx);
		expect(h.focused).toBe(true);
		// While the panel has focus, pi sends alt+s to the panel, not to the shortcut handler.
		shown.comp.handleInput("\x1bs");
		expect(h).toEqual({hidden: false, focused: false});
		expect(shown.comp.render(50).join("\n")).toContain("superego · steer");
		await sc.handler(ctx);
		shown.comp.handleInput("\x1b");
		expect(h).toEqual({hidden: true, focused: false});
		await sc.handler(ctx);
		expect(h).toEqual({hidden: false, focused: true});
		expect(await ext.command("panel", ctx)).toBe("superego: panel hidden");
		expect(h.hidden).toBe(true);
	});

	test("panel keys: p pauses steering into watch and back, m cycles the mode", async () => {
		writeConfig({model: "cloud/overseer"});
		const {api, emit} = fakePi("steer");
		const ext = await superego(api as any);
		const {ctx, notes} = fakeCtx();
		const {shown} = withOverlay(ctx);
		await emit("session_start", {reason: "startup"}, ctx);
		await ext.command("panel", ctx);
		shown.comp.handleInput("p");
		expect(ext.mode).toBe("watch");
		expect(shown.comp.render(50).join("\n")).toContain("watch (paused steer)");
		shown.comp.handleInput("p");
		expect(ext.mode).toBe("steer");
		shown.comp.handleInput("m");
		expect(ext.mode).toBe("watch");
		expect(notes.map((n) => n.text)).toContain("superego: steer → watch");
	});

	test("pause and resume as commands; nothing to pause in watch; no panel without a UI", async () => {
		writeConfig({model: "cloud/overseer"});
		const {api, emit} = fakePi("plan");
		const ext = await superego(api as any);
		const {ctx} = fakeCtx();
		await emit("session_start", {reason: "startup"}, ctx);
		expect(await ext.command("pause", ctx)).toContain("paused");
		expect(ext.mode).toBe("watch");
		expect(await ext.command("pause", ctx)).toContain("already paused");
		expect(await ext.command("resume", ctx)).toBe("superego: watch → plan");
		expect(await ext.command("resume", ctx)).toBe("superego: not paused");
		await ext.command("watch", ctx);
		expect(await ext.command("pause", ctx)).toContain("nothing to pause");
		expect(await ext.command("panel", {...ctx, hasUI: false})).toContain("needs the interactive TUI");
	});
});
