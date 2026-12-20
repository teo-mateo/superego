// Verdict + mode + caps -> what to do (PLAN.md §5.5). Pure.

import type {Mode} from "./config.ts";
import type {Verdict} from "./verdict.ts";

export const STEER_PREFIX = "[superego]";
/** Abort needs this confidence even when allowed. */
export const ABORT_CONFIDENCE = 0.85;

export type Taken =
	| "recorded" // continue, or a verdict that could not be used
	| "watch" // would steer, but mode is watch
	| "below-confidence"
	| "no-problem" // steer that names problem "none"
	| "steered"
	| "nudged" // completion check steer
	| "duplicate" // identical to the previous steer; suppressed
	| "cap" // maxSteers reached
	| "nudge-cap" // maxNudges reached
	| "aborted"
	| "abort-downgraded"; // abort not allowed: sent as a steer

export interface PolicyInput {
	mode: Mode;
	verdict: Verdict;
	/** The verdict parsed and the call succeeded. */
	ok: boolean;
	completion: boolean;
	minConfidence: number;
	maxSteers: number;
	maxNudges: number;
	allowAbort: boolean;
	steers: number;
	nudges: number;
	lastSteerText?: string;
	/** Suppressed duplicate steers in a row so far. */
	failedSteers: number;
}

export interface Decision {
	taken: Taken;
	/** Text to inject as the steer message, prefix included. */
	inject?: string;
	abort?: boolean;
	nudge?: boolean;
	/** Something the human should know about. */
	notify?: {text: string; level: "info" | "warning"};
	failedSteers: number;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function steerText(message: string): string {
	return `${STEER_PREFIX} ${message.trim()}`;
}

export function decide(i: PolicyInput): Decision {
	const v = i.verdict;
	const keep = i.failedSteers;
	if (!i.ok || v.action === "continue") return {taken: "recorded", failedSteers: i.ok ? 0 : keep};
	if (v.problem === "none") return {taken: "no-problem", failedSteers: keep};
	if (v.confidence < i.minConfidence) return {taken: "below-confidence", failedSteers: keep};
	// plan mode talks to the worker only through the brief and the completion check.
	if (i.mode !== "steer" && !(i.mode === "plan" && i.completion)) return {taken: "watch", failedSteers: keep};

	if (v.action === "abort" && i.allowAbort && v.confidence >= ABORT_CONFIDENCE) {
		return {taken: "aborted", abort: true, failedSteers: 0, notify: {text: `superego aborted the run: ${v.reason || v.message}`, level: "warning"}};
	}
	const downgraded = v.action === "abort";
	const downgradeNote = downgraded ? {text: `superego: abort not allowed (allowAbort is off or confidence < ${ABORT_CONFIDENCE}); sent as a steer. Reason: ${v.reason}`, level: "warning" as const} : undefined;

	if (i.completion) {
		if (i.nudges >= i.maxNudges) {
			return {taken: "nudge-cap", failedSteers: keep, notify: {text: `superego: nudge cap (${i.maxNudges}) reached; the worker stopped with the goal unmet: ${v.reason}`, level: "warning"}};
		}
		return {taken: "nudged", inject: steerText(v.message), nudge: true, failedSteers: 0, notify: downgradeNote};
	}

	if (i.steers >= i.maxSteers) {
		return {taken: "cap", failedSteers: keep, notify: {text: `superego: steer cap (${i.maxSteers}) reached; no more steers this session. Last verdict: ${v.reason}`, level: "warning"}};
	}
	if (i.lastSteerText && norm(i.lastSteerText) === norm(v.message)) {
		const failed = keep + 1;
		return {
			taken: "duplicate",
			failedSteers: failed,
			notify: failed >= 2 ? {text: `superego: the worker is not following steers (the same steer was due ${failed + 1} times): ${v.message}`, level: "warning"} : undefined,
		};
	}
	return {taken: downgraded ? "abort-downgraded" : "steered", inject: steerText(v.message), failedSteers: 0, notify: downgradeNote};
}
