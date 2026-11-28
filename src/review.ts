// One review: build the next exchange of the overseer conversation, call the overseer, parse
// the verdict, update state. Shared by index.ts and the replay tool so both behave the same.

import type {Config, Mode} from "./config.ts";
import {budgetChars, type ConvMessage, conversationChars, conversationHash, exchangeCount, fitRequest} from "./conversation.ts";
import type {JudgeResult} from "./judge.ts";
import {compactDigest} from "./digest.ts";
import {chatAnswer, chatMessage, SYSTEM_PROMPT} from "./prompt.ts";
import {toolCallLabel} from "./tools.ts";
import {applyEntry, type EntryData, type State} from "./state.ts";
import {parseVerdict, type Verdict} from "./verdict.ts";

export type CallOverseer = (systemPrompt: string, messages: ConvMessage[]) => Promise<JudgeResult>;

export type ReviewEntry = Extract<EntryData, {kind: "review"}>;

export interface ReviewResult {
	data: ReviewEntry;
	verdict: Verdict;
	/** The verdict parsed and is above the confidence bar with an action other than continue. */
	actionable: boolean;
	judge: JudgeResult;
	/** Fields for the audit line. */
	audit: Record<string, unknown>;
}

export interface ReviewInput {
	trigger: string;
	fired: readonly string[];
	mode: Mode;
	/** Overseer context window in tokens, if known. */
	contextWindow?: number;
	/** Extra text for the review message (the completion check question). */
	question?: string;
	/** Workspace changes since the session started (the completion check). */
	workingTree?: string;
	/** Send only the last N pending turns in full; older ones as compactDigest skeletons. */
	fullTurns?: number;
}

/**
 * Run one review and record it in `state` (as applyEntry would on rebuild). The caller decides
 * what to do with an actionable verdict and may set `steered`/`nudge` on `data` before it is
 * written to the session: it must then call `applyEntry`-equivalent bookkeeping itself
 * (see markSteered).
 */
export async function runReview(state: State, config: Config, input: ReviewInput, call: CallOverseer): Promise<ReviewResult> {
	const pendingTurns = state.pending.length;
	const budget = budgetChars(input.contextWindow, config.maxTokens, SYSTEM_PROMPT);
	const fitted = fitRequest(
		state.conversation,
		{
			review: exchangeCount(state.conversation) + 1,
			fromTurn: state.lastExchangeTurn + 1,
			turn: state.turn,
			trigger: input.trigger,
			fired: input.fired,
			steersGiven: state.steers + state.nudges,
			lastSteer: state.lastSteer,
			digests: state.pending.map((p, i) =>
				input.fullTurns !== undefined && i < state.pending.length - input.fullTurns ? compactDigest(p.digest) : p.digest,
			),
			question: input.question,
			workingTree: input.workingTree,
			previous: state.lastVerdict,
		},
		budget,
	);
	const r = await call(SYSTEM_PROMPT, fitted.messages);
	const parsed = parseVerdict(r.error ? "" : r.text, state.notes);
	const error = r.error ?? parsed.error;
	const v = parsed.verdict;
	// A steer that names no problem ("none") contradicts the prompt's rule; it is recorded only.
	const actionable = parsed.ok && v.action !== "continue" && v.problem !== "none" && v.confidence >= config.minConfidence;

	const data: ReviewEntry = {
		kind: "review",
		turn: state.turn,
		trigger: input.trigger,
		action: v.action,
		problem: v.problem || undefined,
		confidence: v.confidence,
		reason: v.reason,
		message: v.message || undefined,
		notes: v.notes,
		steered: false,
		wouldSteer: actionable,
		costUsd: r.costUsd,
		ms: r.ms,
		error,
		mode: input.mode,
		request: fitted.request,
		reply: r.error || !r.text ? undefined : r.text,
		toolCalls: r.toolCalls?.length ? r.toolCalls.map((c) => toolCallLabel(c.name, c.args)) : undefined,
	};
	applyEntry(state, data);

	const u = r.usage;
	const requestTokens = u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : undefined;
	const audit: Record<string, unknown> = {
		kind: "review",
		turn: state.turn,
		trigger: input.trigger,
		fired: input.fired,
		pendingTurns,
		requestChars: conversationChars(fitted.messages) + SYSTEM_PROMPT.length,
		requestTokens,
		cacheHitRate: requestTokens ? Number(((u?.cacheRead ?? 0) / requestTokens).toFixed(3)) : undefined,
		exchanges: exchangeCount(state.conversation),
		convHash: conversationHash(state.conversation),
		shrunk: fitted.shrunk,
		action: v.action,
		problem: v.problem,
		confidence: v.confidence,
		reason: v.reason,
		message: v.message,
		notes: v.notes,
		wouldSteer: actionable,
		ms: r.ms,
		stopReason: r.stopReason,
		usage: u,
		costUsd: r.costUsd,
		toolCalls: r.toolCalls?.map((c) => ({call: toolCallLabel(c.name, c.args), chars: c.chars, isError: c.isError || undefined})),
		rounds: r.rounds,
		error,
		raw: parsed.ok ? undefined : r.text.slice(0, 2000),
		request: config.auditDigests ? fitted.request : undefined,
	};
	return {data, verdict: v, actionable, judge: r, audit};
}

/** Count a verdict as delivered after runReview already applied it as recorded-only. */
export function markSteered(state: State, data: ReviewEntry, nudge = false): void {
	data.steered = true;
	if (nudge) {
		data.nudge = true;
		state.nudges += 1;
	} else {
		state.steers += 1;
	}
	if (data.message) state.lastSteer = {text: data.message, turn: data.turn};
	if (state.lastVerdict?.turn === data.turn) state.lastVerdict.delivered = true;
}

export type ChatEntry = Extract<EntryData, {kind: "chat"}>;

export interface ChatResult {
	data: ChatEntry;
	/** The answer for the human, without the deliver mark; empty when the call failed. */
	answer: string;
	judge: JudgeResult;
	audit: Record<string, unknown>;
}

/**
 * The human says something to the overseer. Like a review it carries the pending turns and
 * becomes the next exchange of the one conversation, so what the human says there (how to
 * review, what to pass on) shapes later reviews. Recorded in `state` as applyEntry would on
 * rebuild; the caller writes `data` to the session.
 */
export async function runChat(state: State, config: Config, input: {text: string; contextWindow?: number}, call: CallOverseer): Promise<ChatResult> {
	const pendingTurns = state.pending.length;
	const budget = budgetChars(input.contextWindow, config.maxTokens, SYSTEM_PROMPT);
	const fitted = fitRequest(
		state.conversation,
		{
			review: exchangeCount(state.conversation) + 1,
			fromTurn: state.lastExchangeTurn + 1,
			turn: state.turn,
			trigger: "chat",
			fired: [],
			steersGiven: state.steers + state.nudges,
			lastSteer: state.lastSteer,
			digests: state.pending.map((p) => p.digest),
			question: input.text.trim(),
		},
		budget,
		chatMessage,
	);
	const r = await call(SYSTEM_PROMPT, fitted.messages);
	const reply = r.error ? "" : r.text;
	const {answer, deliver} = chatAnswer(reply);
	const error = r.error ?? (answer ? undefined : "empty reply");
	const data: ChatEntry = {
		kind: "chat",
		turn: state.turn,
		text: input.text.trim(),
		request: fitted.request,
		reply: reply || undefined,
		deliver: deliver || undefined,
		costUsd: r.costUsd,
		ms: r.ms,
		error,
		toolCalls: r.toolCalls?.length ? r.toolCalls.map((c) => toolCallLabel(c.name, c.args)) : undefined,
	};
	applyEntry(state, data);

	const u = r.usage;
	const requestTokens = u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : undefined;
	const audit: Record<string, unknown> = {
		kind: "chat",
		turn: state.turn,
		pendingTurns,
		requestChars: conversationChars(fitted.messages) + SYSTEM_PROMPT.length,
		requestTokens,
		cacheHitRate: requestTokens ? Number(((u?.cacheRead ?? 0) / requestTokens).toFixed(3)) : undefined,
		exchanges: exchangeCount(state.conversation),
		convHash: conversationHash(state.conversation),
		shrunk: fitted.shrunk,
		text: data.text,
		answer,
		deliver,
		ms: r.ms,
		stopReason: r.stopReason,
		usage: u,
		costUsd: r.costUsd,
		toolCalls: r.toolCalls?.map((c) => ({call: toolCallLabel(c.name, c.args), chars: c.chars, isError: c.isError || undefined})),
		rounds: r.rounds,
		error,
	};
	return {data, answer, judge: r, audit};
}
