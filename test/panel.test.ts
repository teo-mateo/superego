import {describe, expect, test} from "bun:test";

import {DEFAULTS} from "../src/config.ts";
import {eventDetail, eventLine, nextMode, PLAIN_KIT, parseChecklist, SuperegoPanel} from "../src/panel.ts";
import {applyEntry, newState, type State} from "../src/state.ts";

const theme = {fg: (_c: string, t: string) => t, bold: (t: string) => t};

function panel(state: State, opts: {rows?: number; busy?: number; paused?: string} = {}) {
	const calls: string[] = [];
	const p = new SuperegoPanel(
		{
			state: () => state,
			mode: () => "plan",
			config: () => ({...DEFAULTS, model: "mistral-vibe/mistral-large-4"}),
			busySince: () => opts.busy,
			pausedFrom: () => opts.paused as any,
			rows: () => opts.rows ?? 40,
			now: () => 20_000,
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
		},
	);
	return {p, calls};
}

function busyState(): State {
	const s = newState();
	applyEntry(s, {kind: "brief", brief: "1. Parse ranges A-B.\n2. Max 64 ports.", notes: "[pending] ranges", sent: true, costUsd: 0.01, toolCalls: ['grep(pattern="extra")', 'read_file(path="a.py")']});
	applyEntry(s, {kind: "review", turn: 5, trigger: "cadence", action: "continue", steered: false, confidence: 0.8, reason: "fine", costUsd: 0.002, ms: 3100});
	applyEntry(s, {
		kind: "review",
		turn: 12,
		trigger: "completion",
		action: "steer",
		problem: "early-victory",
		steered: true,
		nudge: true,
		confidence: 0.9,
		message: "Reject bool entries in parse_extra_ports.",
		notes: "Goal: extra ports. [done T8] ranges A-B; [pending] reject bools; [unverified] 64-port cap",
		costUsd: 0.02,
		ms: 41000,
		toolCalls: ["diff(stat=true)"],
	});
	return s;
}

describe("parseChecklist", () => {
	test("splits notes into items at each marker, heading first", () => {
		const c = parseChecklist("Goal: fix parser + test. [done T18] null input; [pending] regression test. 3. [unverified] docs");
		expect(c.heading).toBe("Goal: fix parser + test.");
		expect(c.items).toEqual([
			{status: "done", turn: "T18", text: "null input"},
			{status: "pending", turn: undefined, text: "regression test."},
			{status: "unverified", turn: undefined, text: "docs"},
		]);
	});
	test("notes without markers are all heading", () => {
		expect(parseChecklist("just prose")).toEqual({heading: "just prose", items: []});
		expect(parseChecklist("")).toEqual({heading: "", items: []});
	});
});

describe("timeline lines", () => {
	test("brief, continue, delivered nudge, error", () => {
		const s = busyState();
		expect(eventLine(s.timeline[0]).text).toBe("T0 brief sent · 2 reads");
		expect(eventLine(s.timeline[1])).toEqual({text: "T5 cadence → continue 0.80", tone: "muted"});
		expect(eventLine(s.timeline[2]).text).toBe("T12 completion → nudge early-victory 0.90 ✉ · 1 reads: Reject bool entries in parse_extra_ports.");
		expect(eventLine({kind: "review", turn: 3, trigger: "cadence", action: "continue", steered: false, error: "timeout after 120000 ms"}).tone).toBe("error");
	});
	test("detail lists reason, message, cost and reads", () => {
		const d = eventDetail(busyState().timeline[2]);
		expect(d).toContain("message: Reject bool entries in parse_extra_ports.");
		expect(d).toContain("cost: $0.020 · 41.0s");
		expect(d).toContain("  read diff(stat=true)");
	});
	test("the timeline keeps the entry objects, so later fields show", () => {
		const s = newState();
		const data = {kind: "review" as const, turn: 2, trigger: "cadence", action: "steer", problem: "stuck", steered: false, confidence: 0.9};
		applyEntry(s, data);
		data.steered = true;
		expect(eventLine(s.timeline[0]).text).toContain("✉");
	});
});

describe("SuperegoPanel", () => {
	test("renders header, checklist, brief and timeline within the width", () => {
		const {p} = panel(busyState(), {busy: 8000});
		const lines = p.render(60);
		for (const l of lines) expect(PLAIN_KIT.visibleWidth(l)).toBe(60);
		const text = lines.join("\n");
		expect(text).toContain("superego · plan · mistral-vibe/mistral-large-4");
		expect(text).toContain("reviewing… 12s");
		expect(text).toContain("2 reviews · steers 0/25 · nudges 1/2 · $0.032/$2.00");
		expect(text).toContain("Checklist  1/3 done");
		expect(text).toContain("✅ ranges A-B T8");
		expect(text).toContain("⏳ reject bools");
		expect(text).toContain("❓ 64-port cap");
		expect(text).toContain("Brief (b to open)");
		expect(text).toContain("1. Parse ranges A-B.");
		expect(text).not.toContain("2. Max 64 ports.");
		expect(text).toContain("T12 completion → nudge");
	});

	test("fits the terminal height and keeps the newest timeline lines", () => {
		const s = busyState();
		for (let t = 13; t < 80; t++) applyEntry(s, {kind: "review", turn: t, trigger: "cadence", action: "continue", steered: false});
		const {p} = panel(s, {rows: 24});
		const lines = p.render(50);
		expect(lines.length).toBeLessThanOrEqual(24);
		expect(lines.join("\n")).toContain("T79 cadence");
		expect(lines.join("\n")).not.toContain("T13 cadence");
	});

	test("keys: b opens the brief, enter expands, r/m/g/p call actions, alt+s unfocuses, esc hides", () => {
		const {p, calls} = panel(busyState());
		p.focused = true;
		p.handleInput("b");
		expect(p.render(60).join("\n")).toContain("2. Max 64 ports.");
		p.handleInput("\r");
		expect(p.render(60).join("\n")).toContain("read diff(stat=true)");
		p.handleInput("\x1b[A");
		p.handleInput("\x1b[A");
		expect(p.render(60).join("\n")).toContain("cost: $0.010");
		for (const k of ["r", "m", "g", "p", "\x1bs", "\x1b"]) p.handleInput(k);
		expect(calls).toEqual(["review", "mode", "goal", "pause", "unfocus", "hide"]);
		expect(p.render(60).join("\n")).toContain("esc hide");
	});

	test("an empty session renders placeholders; paused mode is shown", () => {
		const {p} = panel(newState(), {paused: "steer"});
		const text = p.render(44).join("\n");
		expect(text).toContain("no notes yet");
		expect(text).toContain("nothing yet");
		expect(text).toContain("plan (paused steer)");
		expect(text).toContain("idle");
	});

	test("nextMode cycles watch → plan → steer → watch", () => {
		expect([nextMode("watch"), nextMode("plan"), nextMode("steer"), nextMode("off")]).toEqual(["plan", "steer", "watch", "watch"]);
	});
});
