// Text of the verdict cards drawn in the TUI (PLAN.md §2 "What the user sees"). Pure; index.ts
// wraps the result in pi-tui components.

import type {ShowVerdicts} from "./config.ts";
import {chatAnswer} from "./prompt.ts";
import type {EntryData} from "./state.ts";

export type Tone = "dim" | "warning" | "accent" | "error";

export interface Card {
	head: string;
	tone: Tone;
	/** Shown when the entry is expanded. */
	body: string[];
}

const q = (s: string, n = 160) => `"${s.length > n ? `${s.slice(0, n - 1)}…` : s}"`;
const pct = (c: number | undefined) => (typeof c === "number" ? c.toFixed(2) : "?");

/** Card for one superego entry, or undefined when `show` hides it. */
export function verdictCard(data: EntryData, show: ShowVerdicts, minConfidence: number): Card | undefined {
	if (data.kind === "goal") return {head: "◉ superego · goal set", tone: "dim", body: [data.text]};
	if (data.kind === "compact") return {head: `◉ superego · overseer context ${data.keep ? `compacted (kept ${data.keep} review${data.keep === 1 ? "" : "s"})` : "reset"}`, tone: "dim", body: []};
	if (data.kind === "tell") return {head: `◉ superego · you told the overseer: ${q(data.text, 80)}`, tone: "dim", body: [data.text]};
	if (data.kind === "chat") {
		const answer = data.reply ? chatAnswer(data.reply).answer : "";
		if (data.error && !answer) return {head: `◉ superego · chat: ${q(data.text, 80)} · no answer (${data.error})`, tone: "error", body: [data.text]};
		return {head: `◉ superego · chat: ${q(data.text, 80)}${data.deliver ? " · passes it on at the next review" : ""}`, tone: "dim", body: [`you: ${data.text}`, `superego: ${answer}`]};
	}
	if (data.kind === "brief") {
		// A delivered brief is drawn by the message renderer.
		if (data.sent || show === "off") return undefined;
		return {head: `◉ superego · brief not sent${data.error ? ` (${data.error})` : ""}`, tone: data.error ? "error" : "dim", body: data.brief ? [data.brief] : []};
	}
	if (data.kind !== "review" || show === "off") return undefined;

	const notContinue = data.action !== "continue";
	if (show === "steers" && !notContinue && !data.steered) return undefined;
	// A delivered steer is drawn by the steer message renderer; a card would repeat it.
	if (data.steered) return undefined;

	const lead = `◉ superego · ${data.trigger}`;
	const tag = data.problem && data.problem !== "none" ? ` [${data.problem}]` : "";
	let head: string;
	let tone: Tone = "dim";
	if (data.error) {
		head = `${lead} · no verdict (${data.error})`;
		tone = "error";
	} else if (data.taken === "aborted") {
		head = `${lead} · aborted the run${tag} (${pct(data.confidence)}): ${q(data.reason ?? data.message ?? "")}`;
		tone = "error";
	} else if (data.taken === "duplicate") {
		head = `${lead} · steer suppressed, same as the previous one${tag}: ${q(data.message ?? "")}`;
		tone = "warning";
	} else if (data.taken === "cap" || data.taken === "nudge-cap") {
		head = `${lead} · ${data.taken === "cap" ? "steer" : "nudge"} not sent, cap reached${tag}: ${q(data.message ?? "")}`;
		tone = "warning";
	} else if (data.wouldSteer) {
		head = `${lead} · would ${data.action}${tag} (${pct(data.confidence)}): ${q(data.message ?? "")}`;
		tone = "warning";
	} else if (notContinue && data.problem === "none") {
		head = `${lead} · ${data.action} not sent (no problem named): ${q(data.message ?? "")}`;
	} else if (notContinue) {
		head = `${lead} · ${data.action} not sent (${pct(data.confidence)} < ${minConfidence.toFixed(2)}): ${q(data.message ?? "")}`;
	} else {
		head = `${lead} · continue${data.reason ? ` · ${q(data.reason, 100)}` : ""}`;
	}

	const body: string[] = [];
	if (data.problem) body.push(`problem: ${data.problem}`);
	if (data.reason) body.push(`reason: ${data.reason}`);
	if (data.message && (data.steered || data.wouldSteer || notContinue)) body.push(`message: ${data.message}`);
	if (data.notes) body.push(`notes: ${data.notes}`);
	const meta = [
		`turn ${data.turn}`,
		data.mode ? `mode ${data.mode}` : "",
		typeof data.ms === "number" ? `${(data.ms / 1000).toFixed(1)} s` : "",
		typeof data.costUsd === "number" ? `$${data.costUsd.toFixed(4)}` : "",
	].filter(Boolean);
	body.push(meta.join(" · "));
	return {head, tone, body};
}

export interface SteerDetails {
	trigger?: string;
	confidence?: number;
	problem?: string;
	reason?: string;
	nudge?: boolean;
}

/** Text of a delivered steer block (message renderer). */
export function steerBlock(content: string, details: SteerDetails | undefined): Card {
	const d = details ?? {};
	const meta = [d.trigger, d.problem && d.problem !== "none" ? d.problem : "", typeof d.confidence === "number" ? d.confidence.toFixed(2) : ""].filter(Boolean).join(" · ");
	return {
		head: `superego → worker${d.nudge ? " (completion)" : ""}${meta ? ` · ${meta}` : ""}`,
		tone: "accent",
		body: [content.replace(/^\[superego\]\s*/, ""), ...(d.reason ? [`reason: ${d.reason}`] : [])],
	};
}
