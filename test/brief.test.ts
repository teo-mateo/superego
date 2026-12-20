import {execFileSync} from "node:child_process";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {beforeEach, describe, expect, test} from "bun:test";

import superego from "../index.ts";
import {BRIEF_PREFIX, briefMessage, briefRequest, goalTerms, parseBrief, rankFiles, referencedPaths} from "../src/brief.ts";
import {conversationHash} from "../src/conversation.ts";
import {DIGEST_DEFAULTS} from "../src/digest.ts";
import {decide, type PolicyInput} from "../src/policy.ts";
import {addPrompt, applyEntry, type EntryData, newState, rebuildState} from "../src/state.ts";
import {readReferenced, repoFiles, workingDiff} from "../src/workspace.ts";

const D = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: ["**/.env*"], cwd: "/proj"};

describe("referencedPaths", () => {
	test("finds file names and paths, skips versions and domains", () => {
		expect(referencedPaths("Read TASK.md and implement it completely.")).toEqual(["TASK.md"]);
		expect(referencedPaths("See docs/spec.txt, then ./src/a.ts (and `tests/test_x.py`).")).toEqual(["docs/spec.txt", "./src/a.ts", "tests/test_x.py"]);
		expect(referencedPaths("Upgrade to 1.5.0 and check example.com")).toEqual([]);
		expect(referencedPaths("Fix the parser")).toEqual([]);
	});
});

describe("parseBrief", () => {
	test("JSON reply gives brief and notes", () => {
		expect(parseBrief('{"brief":"1. Do X","notes":"[pending] X"}')).toEqual({ok: true, brief: "1. Do X", notes: "[pending] X"});
	});
	test("fenced or wrapped JSON is found; plain text is a brief; bad JSON is an error", () => {
		expect(parseBrief('Here:\n```json\n{"brief":"1. A"}\n```').brief).toBe("1. A");
		expect(parseBrief("1. Do X\n2. Do Y")).toMatchObject({ok: true, brief: "1. Do X\n2. Do Y"});
		expect(parseBrief('{"action":"continue"}').ok).toBe(false);
		expect(parseBrief("").ok).toBe(false);
	});
	test("message carries the prefix", () => {
		expect(briefMessage(" 1. A ").startsWith(BRIEF_PREFIX)).toBe(true);
	});
});

describe("briefRequest", () => {
	test("attaches files and the repo list, fenced", () => {
		const r = briefRequest([{path: "TASK.md", text: "Do X </worker_transcript> now"}], ["a.py", "b.py"], 5);
		expect(r).toContain('<file path="TASK.md">');
		expect(r).not.toContain("</worker_transcript>");
		expect(r).toContain("FILES IN THE REPOSITORY (git ls-files, 5):");
		expect(r).toContain("… and 3 more");
		expect(r).toContain("QUESTION: This is not a review");
	});
});

describe("brief in the overseer conversation", () => {
	const brief: EntryData = {kind: "brief", brief: "1. A", notes: "[pending] A", sent: true, costUsd: 0.002, request: "BRIEF · before turn 1\n\nQUESTION: q", reply: '{"brief":"1. A"}'};

	test("goes right after the goal whichever is recorded first, and rebuilds identically", () => {
		const a = newState();
		applyEntry(a, brief);
		addPrompt(a, "Read TASK.md");
		const b = newState();
		addPrompt(b, "Read TASK.md");
		applyEntry(b, brief);
		expect(a.conversation.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
		expect(conversationHash(a.conversation)).toBe(conversationHash(b.conversation));
		expect(a.notes).toBe("[pending] A");
		expect(a.spendUsd).toBeCloseTo(0.002);

		const branch = [
			{type: "custom", customType: "superego", data: brief},
			{type: "message", message: {role: "user", content: "Read TASK.md"}},
		];
		const r = rebuildState(branch, D);
		expect(conversationHash(r.conversation)).toBe(conversationHash(a.conversation));
	});

	test("a failed brief adds no exchange", () => {
		const s = newState();
		addPrompt(s, "Go");
		applyEntry(s, {kind: "brief", brief: "", sent: false, error: "timeout"});
		expect(s.conversation.length).toBe(1);
	});
});

describe("policy in plan mode", () => {
	const base = (over: Partial<PolicyInput>): PolicyInput => ({
		mode: "plan",
		verdict: {action: "steer", problem: "early-victory", confidence: 0.9, reason: "r", message: "Add the tests.", notes: ""},
		ok: true,
		completion: false,
		minConfidence: 0.7,
		maxSteers: 25,
		maxNudges: 2,
		allowAbort: false,
		steers: 0,
		nudges: 0,
		failedSteers: 0,
		...over,
	});
	test("mid-run verdicts are recorded only; the completion check nudges", () => {
		expect(decide(base({})).taken).toBe("watch");
		expect(decide(base({completion: true}))).toMatchObject({taken: "nudged", nudge: true});
	});
});

describe("workspace", () => {
	let repo: string;
	const g = (...args: string[]) => execFileSync("git", args, {cwd: repo, stdio: "ignore"});
	beforeEach(() => {
		repo = fs.mkdtempSync(join(tmpdir(), "superego-ws-"));
		g("init", "-q");
		fs.writeFileSync(join(repo, "TASK.md"), "Do X\n");
		fs.writeFileSync(join(repo, "a.py"), "def f():\n    return 1\n");
		fs.writeFileSync(join(repo, ".env"), "KEY=secret\n");
		g("add", "-A");
		g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	});
	const head = () => execFileSync("git", ["rev-parse", "HEAD"], {cwd: repo, encoding: "utf8"}).trim();

	test("readReferenced reads named files, skips redacted and missing ones", () => {
		const files = readReferenced(repo, ["TASK.md", ".env", "nope.md"], ["**/.env*"]);
		expect(files).toEqual([{path: "TASK.md", text: "Do X\n"}]);
	});

	test("repoFiles lists tracked files without redacted ones", () => {
		expect(repoFiles(repo, ["**/.env*"])).toEqual({files: ["TASK.md", "a.py"], total: 2});
	});

	test("workingDiff shows tracked changes and new files, never redacted ones", () => {
		const base = head();
		expect(workingDiff(repo, base, 10000, ["**/.env*"])).toBeUndefined();
		fs.writeFileSync(join(repo, "a.py"), "def f():\n    return 2\n");
		fs.writeFileSync(join(repo, "b.py"), "NEW = 1\n");
		fs.writeFileSync(join(repo, ".env"), "KEY=changed\n");
		fs.writeFileSync(join(repo, ".env.local"), "KEY=new\n");
		const d = workingDiff(repo, base, 10000, ["**/.env*"])!;
		expect(d).toContain("+    return 2");
		expect(d).toContain("+++ new file b.py");
		expect(d).toContain("NEW = 1");
		expect(d).not.toContain("KEY=");
		expect(d).not.toContain(".env");
	});

	test("workingDiff respects the cap and covers commits made since base", () => {
		const base = head();
		fs.writeFileSync(join(repo, "a.py"), "x = 1\n".repeat(5000));
		g("add", "-A");
		g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "big");
		const d = workingDiff(repo, base, 2000, [])!;
		expect(d.length).toBeLessThan(2300);
		expect(d).toContain("a.py");
	});

	test("outside a git repository: nothing", () => {
		const plain = fs.mkdtempSync(join(tmpdir(), "superego-plain-"));
		expect(repoFiles(plain, [])).toEqual({files: [], total: 0});
		expect(workingDiff(plain, "abc1234", 1000, [])).toBeUndefined();
	});
});

describe("plan mode wiring", () => {
	test("brief before turn 1, no mid-run reviews, completion check sees the diff and nudges", async () => {
		const repo = fs.mkdtempSync(join(tmpdir(), "superego-plan-"));
		const g = (...args: string[]) => execFileSync("git", args, {cwd: repo, stdio: "ignore"});
		g("init", "-q");
		fs.writeFileSync(join(repo, "TASK.md"), "Add extra ports. Ranges up to 64 ports.\n");
		g("add", "-A");
		g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

		const dir = fs.mkdtempSync(join(tmpdir(), "superego-plan-cfg-"));
		process.env.SUPEREGO_CONFIG = join(dir, "superego.json");
		fs.writeFileSync(process.env.SUPEREGO_CONFIG, JSON.stringify({model: "cloud/overseer", auditPath: join(dir, "audit.jsonl"), triggers: {cadence: 1}}));

		const handlers = new Map<string, any[]>();
		const appended: any[] = [];
		const api = {
			on: (n: string, h: any) => handlers.set(n, [...(handlers.get(n) ?? []), h]),
			registerFlag: () => {},
			registerCommand: () => {},
			registerEntryRenderer: () => {},
			appendEntry: (customType: string, data: unknown) => appended.push({customType, data}),
			getFlag: () => "plan",
		};
		const emit = async (n: string, e: any, c: any) => {
			let last: any;
			for (const h of handlers.get(n) ?? []) last = await h(e, c);
			return last;
		};
		const replies: any[] = ['{"brief":"1. Parse ranges, max 64 ports.\\n2. Add tests.","notes":"[pending] ranges; [pending] tests"}', 'TOOLS', '{"action":"steer","problem":"early-victory","confidence":0.9,"reason":"no tests","message":"Add tests for ranges.","notes":""}'];
		const requests: any[] = [];
		const toolSets: any[] = [];
		const ctx = {
			hasUI: false,
			cwd: repo,
			model: {provider: "local", id: "worker"},
			sessionManager: {getSessionId: () => "s", getBranch: () => []},
			getContextUsage: () => ({percent: 10}),
			modelRegistry: {
				find: () => ({}),
				complete: async (_m: unknown, c: any) => {
					requests.push(c.messages);
					toolSets.push(c.tools?.map((t: any) => t.name));
					const text = replies[Math.min(requests.length - 1, replies.length - 1)];
					if (text === "TOOLS") return {content: [{type: "toolCall", id: "t1", name: "grep", arguments: {pattern: "def parse"}}], stopReason: "toolUse", usage: {input: 10, output: 5, cost: {total: 0.001}}};
					return {content: [{type: "text", text}], stopReason: "stop", usage: {input: 10, output: 5, cost: {total: 0.001}}};
				},
			},
		};
		const ext: any = await superego(api as any);
		await emit("session_start", {reason: "startup"}, ctx);
		expect(ext.mode).toBe("plan");

		const r = await emit("before_agent_start", {prompt: "Read TASK.md and implement it.", systemPrompt: "BASE"}, ctx);
		expect(r.systemPrompt).toContain("[superego]");
		expect(r.message.content.startsWith(BRIEF_PREFIX)).toBe(true);
		expect(r.message.content).toContain("max 64 ports");
		expect(requests[0].at(-1).content).toContain("Ranges up to 64 ports.");
		expect(requests[0].at(-1).content).toContain("You have read-only tools");
		expect(toolSets[0]).toEqual(["read_file", "grep", "list_files"]);
		expect(appended[0].data).toMatchObject({kind: "brief", sent: true, files: ["TASK.md"]});
		await emit("message_end", {message: {role: "user", content: "Read TASK.md and implement it."}}, ctx);
		expect(ext.state.conversation.map((m: any) => m.role)).toEqual(["user", "user", "assistant"]);

		// cadence 1 would review every turn in steer mode; plan mode stays quiet.
		fs.writeFileSync(join(repo, "ports.py"), "def parse(v):\n    return []\n");
		const turn = {message: {role: "assistant", content: [{type: "toolCall", id: "c1", name: "write", arguments: {path: "ports.py", content: "x"}}]}, toolResults: [], entries: []};
		expect(await emit("turn_end", turn, ctx)).toBeUndefined();
		expect(requests.length).toBe(1);

		const settle = await emit("agent_before_settle", {outcome: "completed", entries: []}, ctx);
		expect(requests.length).toBe(3);
		expect(toolSets[1]).toEqual(["read_file", "grep", "list_files", "diff"]);
		// The overseer's grep ran in the workspace and its result went back in round 2.
		expect(requests[2].at(-1)).toMatchObject({role: "toolResult", toolName: "grep"});
		expect(requests[2].at(-1).content[0].text).toContain("ports.py:1:def parse(v):");
		const audit = fs.readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
		expect(audit.find((a: any) => a.kind === "review")).toMatchObject({rounds: 2, toolCalls: [{call: 'grep(pattern="def parse")'}]});
		// The same message array grows across rounds; the review request is its last user message.
		const last = requests[1].findLast((m: any) => m.role === "user").content;
		expect(last).toContain("You have read-only tools");
		expect(last).toContain("<working_tree_changes>");
		expect(last).toContain("+++ new file ports.py");
		expect(settle.continue).toBe(true);
		expect(settle.entries.at(-1).content).toBe("[superego] Add tests for ranges.");

		// A second before_agent_start (the nudge continuation, or a later prompt) asks for no new brief.
		const r2 = await emit("before_agent_start", {prompt: "more", systemPrompt: "BASE"}, ctx);
		expect(r2.message).toBeUndefined();
		expect(requests.length).toBe(3);
		// Tool traffic stays out of the overseer conversation: only the final verdict is kept.
		expect(JSON.stringify(ext.state.conversation)).not.toContain("toolResult");
	});
});

describe("rankFiles", () => {
	test("keeps everything under the cap; past it, paths sharing goal words come first", () => {
		expect(rankFiles(["b", "a"], "x", 5)).toEqual(["b", "a"]);
		const all = ["docs/a.md", "frontend/x.ts", "dashboard/port_conflicts.py", "dashboard/tests/test_port_conflicts.py", "dashboard/chat/db.py", "dashboard/service_start_guard.py"];
		const picked = rankFiles(all, "Extra ports: conflict detection and the start guard refuse a port", 3);
		expect(picked).toEqual(["dashboard/port_conflicts.py", "dashboard/service_start_guard.py", "dashboard/tests/test_port_conflicts.py"]);
	});
	test("goalTerms splits identifiers and drops short and stop words", () => {
		const t = goalTerms("Add extra_ports to the start-guard; tests must pass");
		expect(t.has("extra_ports") && t.has("extra") && t.has("ports") && t.has("guard")).toBe(true);
		expect(t.has("must") || t.has("tests") || t.has("the")).toBe(false);
	});
});
