// "Review now?" and why (PLAN.md §5.2). Pure.
//
// Heuristic triggers only count turns after the last review ("fresh evidence"), so a review
// is not re-fired every cooldown on the same loop it already judged.

import type {TriggerConfig} from "./config.ts";
import type {ContentBlock, ToolResult, TurnMessage} from "./digest.ts";

export interface TurnFeatures {
	turn: number;
	/** `name args-json` per tool call. */
	calls: string[];
	/** At least one tool result had isError. */
	errored: boolean;
	/** Normalised text of errored results. */
	errors: string[];
	thinking: string;
	/** Made a write/edit-like call. */
	wrote: boolean;
}

export type Trigger =
	| "manual"
	| "post-steer"
	| "repeat-call"
	| "same-error"
	| "error-streak"
	| "thinking-loop"
	| "no-progress"
	| "context-pressure"
	| "cadence";

/** Evaluation order: the first firing trigger is the one reported. */
export const TRIGGER_ORDER: readonly Trigger[] = [
	"manual",
	"post-steer",
	"repeat-call",
	"same-error",
	"error-streak",
	"thinking-loop",
	"no-progress",
	"context-pressure",
	"cadence",
];

const WRITE_TOOLS = /^(write|edit|multi_?edit|apply_?patch|str_replace\w*|create_file|notebook_?edit)$/i;
const SHELL_WRITE = /(^|[\s;&|])(sed\s+-i|tee\s|patch\s|git\s+(apply|commit|mv|rm)|mv\s|cp\s|mkdir\s|touch\s)|[^<>2&]>{1,2}\s*[^\s&>]/;

const FEATURE_THINKING_CAP = 4000;

function stableJson(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
	if (v && typeof v === "object") {
		return `{${Object.keys(v as object)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v) ?? "null";
}

/** Error text -> comparable key: lowercased, numbers/hex/paths/whitespace folded, capped. */
export function normaliseError(s: string): string {
	return s
		.toLowerCase()
		.replace(/0x[0-9a-f]+|\b[0-9a-f]{8,}\b/g, "#")
		.replace(/\d+(\.\d+)*/g, "#")
		.replace(/(\/[\w.-]+)+/g, "/…")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200);
}

function resultText(r: ToolResult): string {
	if (typeof r.content === "string") return r.content;
	return (r.content ?? []).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n");
}

export function turnFeatures(turn: number, message: TurnMessage, toolResults: ToolResult[]): TurnFeatures {
	const blocks: ContentBlock[] = Array.isArray(message.content) ? message.content : [];
	const calls = blocks.filter((b) => b.type === "toolCall");
	const wrote = calls.some((c) => {
		if (WRITE_TOOLS.test(c.name ?? "")) return true;
		const cmd = (c.arguments as {command?: unknown} | undefined)?.command;
		return typeof cmd === "string" && SHELL_WRITE.test(cmd);
	});
	const errs = toolResults.filter((r) => r.isError);
	return {
		turn,
		calls: calls.map((c) => `${c.name ?? "?"} ${stableJson(c.arguments ?? {})}`),
		errored: errs.length > 0,
		errors: errs.map((r) => normaliseError(resultText(r))).filter(Boolean),
		thinking: blocks
			.filter((b) => b.type === "thinking")
			.map((b) => b.thinking ?? "")
			.join("\n")
			.slice(0, FEATURE_THINKING_CAP),
		wrote,
	};
}

function trigrams(s: string): Set<string> {
	const w = s.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
	const out = new Set<string>();
	for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
	return out;
}

/** Jaccard similarity of word trigrams. */
export function similarity(a: string, b: string): number {
	const A = trigrams(a);
	const B = trigrams(b);
	if (A.size === 0 || B.size === 0) return 0;
	let inter = 0;
	for (const t of A) if (B.has(t)) inter++;
	return inter / (A.size + B.size - inter);
}

export interface TriggerInput {
	/** Superego's turn counter after recording the current turn. */
	turn: number;
	/** Recent turn features, oldest first, current turn last. */
	features: readonly TurnFeatures[];
	lastReviewTurn: number;
	/** Turn of the last write/edit, 0 if none. */
	lastWriteTurn: number;
	lastSteerTurn?: number;
	/** Context usage percent (0-100), if known. */
	contextPercent?: number;
	/** Context pressure already reviewed since usage last went above the threshold. */
	pressureReviewed: boolean;
	manual: boolean;
}

export interface TriggerOptions extends TriggerConfig {
	thinkingSimilarity: number;
	minThinkingChars: number;
}

export const TRIGGER_EXTRAS = {thinkingSimilarity: 0.8, minThinkingChars: 80};

export interface TriggerDecision {
	review: boolean;
	/** First firing trigger in TRIGGER_ORDER, when review is true. */
	trigger?: Trigger;
	/** Every trigger whose condition holds, cooldown aside. */
	fired: Trigger[];
	/** True when something fired but the cooldown blocked it. */
	cooledDown: boolean;
}

function maxCount(xs: string[]): number {
	const m = new Map<string, number>();
	let best = 0;
	for (const x of xs) {
		const n = (m.get(x) ?? 0) + 1;
		m.set(x, n);
		if (n > best) best = n;
	}
	return best;
}

export function evaluateTriggers(i: TriggerInput, o: TriggerOptions): TriggerDecision {
	const fresh = i.features.filter((f) => f.turn > i.lastReviewTurn);
	const fired = new Set<Trigger>();

	if (i.manual) fired.add("manual");
	if (i.lastSteerTurn !== undefined && i.lastSteerTurn > 0 && i.turn - i.lastSteerTurn === o.postSteer && i.lastReviewTurn < i.turn) {
		fired.add("post-steer");
	}
	if (maxCount(fresh.flatMap((f) => f.calls)) >= o.repeatCall) fired.add("repeat-call");
	if (maxCount(fresh.flatMap((f) => [...new Set(f.errors)])) >= o.sameError) fired.add("same-error");

	const tail = fresh.slice(-o.errorStreak);
	if (tail.length >= o.errorStreak && tail.every((f) => f.errored)) fired.add("error-streak");

	let similarPairs = 0;
	for (let k = 1; k < fresh.length; k++) {
		const a = fresh[k - 1].thinking;
		const b = fresh[k].thinking;
		if (a.length >= o.minThinkingChars && b.length >= o.minThinkingChars && similarity(a, b) > o.thinkingSimilarity) similarPairs++;
	}
	if (similarPairs >= 2) fired.add("thinking-loop");

	if (i.turn - Math.max(i.lastWriteTurn, i.lastReviewTurn) >= o.noProgress) fired.add("no-progress");
	if (i.contextPercent !== undefined && i.contextPercent > o.contextPressure && !i.pressureReviewed) fired.add("context-pressure");
	if (i.turn - i.lastReviewTurn >= o.cadence) fired.add("cadence");

	const ordered = TRIGGER_ORDER.filter((t) => fired.has(t));
	if (ordered.length === 0) return {review: false, fired: [], cooledDown: false};
	const cooled = i.turn - i.lastReviewTurn < o.cooldown;
	const trigger = ordered.includes("manual") ? "manual" : cooled ? undefined : ordered[0];
	return {review: trigger !== undefined, trigger, fired: ordered, cooledDown: trigger === undefined};
}
