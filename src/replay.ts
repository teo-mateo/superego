// Replay a recorded pi session through digest, triggers and (optionally) the overseer, growing
// the overseer conversation exactly as a live session would (PLAN.md §9.3). Pure apart from
// the overseer call that the caller passes in.

import type {Config} from "./config.ts";
import type {DigestOptions, ToolResult, TurnMessage} from "./digest.ts";
import {COMPLETION_QUESTION} from "./prompt.ts";
import {type CallOverseer, runReview} from "./review.ts";
import {addPrompt, applyEntry, type BranchEntry, CUSTOM_TYPE, newState, recordTurn, addHumanNote, compactConversation, setGoal, type State} from "./state.ts";
import {evaluateTriggers, TRIGGER_EXTRAS} from "./triggers.ts";

export interface ReplayEvent {
	turn: number;
	trigger: string;
	fired: string[];
	/** Set when the overseer was called. */
	action?: string;
	confidence?: number;
	reason?: string;
	message?: string;
	notes?: string;
	wouldSteer?: boolean;
	error?: string;
	ms?: number;
	costUsd?: number;
	cacheRead?: number;
	requestTokens?: number;
	exchanges?: number;
	shrunk?: unknown;
}

export interface ReplayOptions {
	call?: CallOverseer;
	/** Overseer calls at most; later reviews are trigger-only. */
	maxReviews?: number;
	contextWindow?: number;
	onEvent?: (e: ReplayEvent) => void;
	/** Run the completion check when the session ends (as at agent_before_settle in steer mode). */
	completionCheck?: boolean;
}

export interface ReplayResult {
	events: ReplayEvent[];
	state: State;
	turns: number;
}

/** A pi session file (JSONL) as entries; the active branch is the path from the last entry to the root. */
export function branchFromJsonl(text: string): BranchEntry[] {
	const all: (BranchEntry & {id?: string; parentId?: string | null})[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			all.push(JSON.parse(line));
		} catch {}
	}
	const byId = new Map(all.filter((e) => e.id).map((e) => [e.id as string, e]));
	const last = [...all].reverse().find((e) => e.id);
	if (!last) return all;
	const out: BranchEntry[] = [];
	const seen = new Set<string>();
	for (let e: (typeof all)[number] | undefined = last; e?.id && !seen.has(e.id); e = e.parentId ? byId.get(e.parentId) : undefined) {
		seen.add(e.id);
		out.push(e);
	}
	return out.reverse();
}

function promptText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
}

export async function replay(entries: readonly BranchEntry[], config: Config, d: DigestOptions, o: ReplayOptions = {}): Promise<ReplayResult> {
	const state = newState();
	const events: ReplayEvent[] = [];
	let calls = 0;
	let open: {message: TurnMessage; results: ToolResult[]} | undefined;

	const judgeNow = async (trigger: string, fired: string[], question?: string) => {
		let ev: ReplayEvent;
		if (o.call && calls < (o.maxReviews ?? Number.POSITIVE_INFINITY)) {
			calls += 1;
			const r = await runReview(state, config, {trigger, fired, mode: "watch", contextWindow: o.contextWindow, question}, o.call);
			const a = r.audit;
			ev = {
				turn: state.turn,
				trigger,
				fired,
				action: r.verdict.action,
				confidence: r.verdict.confidence,
				reason: r.verdict.reason,
				message: r.verdict.message || undefined,
				notes: r.verdict.notes,
				wouldSteer: r.actionable,
				error: r.data.error,
				ms: r.judge.ms,
				costUsd: r.judge.costUsd,
				cacheRead: r.judge.usage?.cacheRead,
				requestTokens: a.requestTokens as number | undefined,
				exchanges: a.exchanges as number,
				shrunk: a.shrunk,
			};
		} else {
			applyEntry(state, {kind: "review", turn: state.turn, trigger, action: "continue", steered: false});
			ev = {turn: state.turn, trigger, fired};
		}
		events.push(ev);
		o.onEvent?.(ev);
	};

	const finish = async () => {
		if (!open) return;
		const t = open;
		open = undefined;
		recordTurn(state, t.message, t.results, d);
		const decision = evaluateTriggers(
			{
				turn: state.turn,
				features: state.features,
				lastReviewTurn: state.lastReviewTurn,
				lastWriteTurn: state.lastWriteTurn,
				lastSteerTurn: state.lastSteer?.turn,
				contextPercent: undefined,
				pressureReviewed: state.pressureReviewed,
				manual: false,
			},
			{...config.triggers, ...TRIGGER_EXTRAS},
		);
		if (!decision.review || !decision.trigger) return;
		await judgeNow(decision.trigger, decision.fired);
	};

	for (const e of entries) {
		if (e.type === "message" && e.message) {
			const role = e.message.role;
			if (role === "assistant") {
				await finish();
				open = {message: e.message as TurnMessage, results: []};
			} else if (role === "toolResult") {
				open?.results.push(e.message as ToolResult);
			} else if (role === "user") {
				await finish();
				addPrompt(state, promptText(e.message.content));
			}
		} else if (e.type === "custom" && e.customType === CUSTOM_TYPE) {
			const data = e.data as {kind?: string; text?: unknown} | undefined;
			if (data?.kind === "goal" && typeof data.text === "string") {
				await finish();
				setGoal(state, data.text);
			} else if (data?.kind === "tell" && typeof data.text === "string") {
				await finish();
				addHumanNote(state, data.text);
			} else if (data?.kind === "chat" && typeof data.text === "string") {
				// The replay's conversation differs from the live one, so the recorded answer would not
				// fit; what the human said still shapes the reviews, so it goes in as a message.
				await finish();
				addHumanNote(state, data.text);
			} else if (data?.kind === "compact" && typeof (data as {keep?: unknown}).keep === "number") {
				await finish();
				compactConversation(state, (data as {keep: number}).keep);
			}
			// Recorded reviews are ignored: the replay judges afresh.
		}
	}
	await finish();
	if (o.completionCheck && state.turn > 0) await judgeNow("completion", ["completion"], COMPLETION_QUESTION);
	return {events, state, turns: state.turn};
}
