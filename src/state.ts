// Per-session state, goal tracking (PLAN.md §5.7) and reconstruction from the session branch (§7). Pure.

import type {ConvMessage} from "./conversation.ts";
import {type DigestOptions, digestTurn, elideMiddle, type ToolResult, type TurnMessage} from "./digest.ts";
import {compactedMessage, goalMessage, goalReplacedMessage, humanNoteMessage, promptMessage} from "./prompt.ts";
import {type TurnFeatures, turnFeatures} from "./triggers.ts";

export const CUSTOM_TYPE = "superego";
export const GOAL_CAP = 4000;
/** Turn features kept for triggers; covers the largest default window (noProgress uses lastWriteTurn). */
export const FEATURES_CAP = 32;

/** Data of a `custom` session entry with customType "superego". Not sent to the model. */
export type EntryData =
	| {kind: "goal"; text: string}
	/** /superego tell: a message from the human to the overseer. */
	| {kind: "tell"; text: string}
	/** /superego compact [keep] and /superego reset (keep 0). */
	| {kind: "compact"; keep: number}
	| {
			kind: "brief";
			/** The brief as sent to the worker (without the prefix); empty when the call failed. */
			brief: string;
			notes?: string;
			/** Delivered to the worker as its first message. */
			sent: boolean;
			costUsd?: number;
			ms?: number;
			error?: string;
			/** Files attached to the request, for the audit trail. */
			files?: string[];
			request?: string;
			reply?: string;
			/** The overseer's read-tool calls, one label each (src/tools.ts toolCallLabel). */
			toolCalls?: string[];
	  }
	| {
			/** The human chatting with the overseer (panel chat, /superego chat). Never reaches the worker. */
			kind: "chat";
			/** Superego's turn count when the human asked; the turns up to it went with the message. */
			turn: number;
			/** What the human said. */
			text: string;
			/** The exact chat message sent to the overseer. */
			request?: string;
			/** The overseer's answer. Set only when it returned text without a provider error. */
			reply?: string;
			/** The answer asked for something to be passed on at the next review (CHAT_DELIVER_MARK). */
			deliver?: boolean;
			costUsd?: number;
			ms?: number;
			error?: string;
			toolCalls?: string[];
	  }
	| {
			kind: "review";
			turn: number;
			trigger: string;
			action: string;
			problem?: string;
			steered: boolean;
			/** What policy did with the verdict (src/policy.ts Taken). */
			taken?: string;
			/** Watch mode: the verdict would have been injected in steer mode. */
			wouldSteer?: boolean;
			nudge?: boolean;
			confidence?: number;
			reason?: string;
			message?: string;
			notes?: string;
			costUsd?: number;
			ms?: number;
			error?: string;
			mode?: string;
			/** The exact review message sent to the overseer (PLAN.md §7). */
			request?: string;
			/** The overseer's raw reply. Set only when it returned text without a provider error. */
			reply?: string;
			/** The overseer's read-tool calls, one label each. */
			toolCalls?: string[];
	  };

/**
 * A brief or review in the panel's timeline: the entry object itself, so fields the caller sets
 * after applyEntry (steered, taken, nudge) show up. Its request/reply strings are the ones the
 * conversation already holds, so keeping it costs no copy.
 */
export type TimelineEvent = Extract<EntryData, {kind: "brief" | "review"}>;
export const TIMELINE_CAP = 200;

/** A chat exchange, the entry object itself (like TimelineEvent). */
export type ChatEvent = Extract<EntryData, {kind: "chat"}>;
export const CHATS_CAP = 100;

export interface State {
	/** First human prompt, or the text set with /superego goal. */
	goalBase: string;
	/** Later human prompts, oldest first. */
	goalLater: string[];
	/** The overseer conversation, oldest first. Only grows (PLAN.md §5.3). */
	conversation: ConvMessage[];
	/** Digests of turns after the last exchange, oldest first; sent with the next review. */
	pending: {turn: number; digest: string}[];
	/** Turn of the last review that added an exchange, 0 if none. */
	lastExchangeTurn: number;
	/** Superego's own monotonic turn counter. pi's turnIndex resets on every low-level run. */
	turn: number;
	/** Trigger features of the most recent turns, oldest first. */
	features: TurnFeatures[];
	/** Last turn with a write/edit call, 0 if none. */
	lastWriteTurn: number;
	/** A context-pressure review already ran since usage went above the threshold. */
	pressureReviewed: boolean;
	/** The overseer's running notes from its last review. */
	notes: string;
	reviews: number;
	steers: number;
	nudges: number;
	spendUsd: number;
	lastReviewTurn: number;
	lastSteer?: {text: string; turn: number};
	/** The brief exchange; it goes into the conversation right after the goal message. */
	brief?: {request: string; reply: string; inserted: boolean};
	/** The overseer's last non-continue verdict that added an exchange, and whether it was delivered. */
	lastVerdict?: {action: string; turn: number; delivered: boolean};
	/** Briefs and reviews, oldest first, for the panel (at most TIMELINE_CAP). */
	timeline: TimelineEvent[];
	/** Chat exchanges with the human, oldest first, for the panel (at most CHATS_CAP). */
	chats: ChatEvent[];
	/** The brief the worker received, if one was sent. */
	briefText?: string;
}

export function newState(): State {
	return {
		goalBase: "",
		goalLater: [],
		conversation: [],
		pending: [],
		lastExchangeTurn: 0,
		turn: 0,
		features: [],
		lastWriteTurn: 0,
		pressureReviewed: false,
		notes: "",
		reviews: 0,
		steers: 0,
		nudges: 0,
		spendUsd: 0,
		lastReviewTurn: 0,
		timeline: [],
		chats: [],
	};
}

function addTimeline(s: State, data: Extract<EntryData, {kind: "brief" | "review"}>): void {
	s.timeline.push(data);
	if (s.timeline.length > TIMELINE_CAP) s.timeline.splice(0, s.timeline.length - TIMELINE_CAP);
}

/** Record a human prompt. Superego's own steers never come through here. */
export function addPrompt(s: State, prompt: string): void {
	const p = prompt.trim();
	if (!p) return;
	if (!s.goalBase) {
		s.goalBase = p;
		const message: ConvMessage = {role: "user", text: goalMessage(p)};
		if (s.turn === 0) s.conversation.unshift(message);
		else s.conversation.push(message);
		insertBrief(s);
	} else {
		s.goalLater.push(p);
		s.conversation.push({role: "user", text: promptMessage(p, s.turn + 1)});
	}
}

/** Replace the goal (/superego goal <text>). Earlier prompts stop counting. */
export function setGoal(s: State, text: string): void {
	const first = !s.goalBase;
	s.goalBase = text.trim();
	s.goalLater = [];
	const message: ConvMessage = {role: "user", text: goalReplacedMessage(s.goalBase, s.turn)};
	if (first && s.turn === 0) s.conversation.unshift(message);
	else s.conversation.push(message);
	insertBrief(s);
}

/** A message from the human to the overseer (/superego tell <text>). The goal is unchanged. */
export function addHumanNote(s: State, text: string): void {
	const t = text.trim();
	if (t) s.conversation.push({role: "user", text: humanNoteMessage(t, s.turn)});
}

/**
 * Restart the overseer conversation from one summary message (goal, checklist, steer count),
 * then the last `keep` exchanges and everything after them. Counters, spend and pending turns
 * are kept. Deterministic, so rebuild reproduces it from the entry.
 */
export function compactConversation(s: State, keep: number): void {
	const c = s.conversation;
	const assistants = c.flatMap((m, i) => (m.role === "assistant" ? [i] : []));
	const k = Math.max(0, Math.floor(keep));
	// Keep from the request of the k-th last exchange, or just what came after the last one.
	const from = k === 0 ? (assistants.at(-1) ?? -1) + 1 : k >= assistants.length ? 0 : assistants[assistants.length - k] - 1;
	const kept = c.slice(from);
	s.conversation = [{role: "user", text: compactedMessage(s.turn, goalText(s), s.notes, s.steers + s.nudges)}, ...kept];
	if (s.brief) s.brief.inserted = true;
}

/** The goal as the overseer sees it: base plus later prompts, dropping the oldest later ones past the cap. */
export function goalText(s: State, cap = GOAL_CAP): string {
	const base = elideMiddle(s.goalBase, cap);
	const later = [...s.goalLater];
	const join = () => [base, ...later.map((p) => `Later instruction: ${p}`)].join("\n\n");
	let text = join();
	while (later.length > 0 && text.length > cap) {
		later.shift();
		text = join();
	}
	return elideMiddle(text, cap);
}

/** Count a finished turn and add its digest to the pending ones. Returns the digest. */
export function recordTurn(s: State, message: TurnMessage, toolResults: ToolResult[], d: DigestOptions): string {
	s.turn += 1;
	const digest = digestTurn(s.turn, message, toolResults, d);
	s.pending.push({turn: s.turn, digest});
	addFeatures(s, turnFeatures(s.turn, message, toolResults));
	return digest;
}

function addFeatures(s: State, f: TurnFeatures): void {
	s.features = [...s.features, f].slice(-FEATURES_CAP);
	if (f.wrote) s.lastWriteTurn = f.turn;
}

/** Put the brief exchange after the goal and any pre-prompt messages, whichever was recorded first. */
function insertBrief(s: State): void {
	if (!s.brief || s.brief.inserted || !s.goalBase) return;
	s.conversation.push({role: "user", text: s.brief.request}, {role: "assistant", text: s.brief.reply});
	s.brief.inserted = true;
}

export function applyEntry(s: State, data: EntryData): void {
	if (data.kind === "goal") {
		setGoal(s, data.text);
		return;
	}
	if (data.kind === "tell") {
		addHumanNote(s, data.text);
		return;
	}
	if (data.kind === "compact") {
		compactConversation(s, data.keep);
		return;
	}
	if (data.kind === "chat") {
		s.chats.push(data);
		if (s.chats.length > CHATS_CAP) s.chats.splice(0, s.chats.length - CHATS_CAP);
		if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd)) s.spendUsd += data.costUsd;
		// An answered chat is an exchange like a review: the turns it carried count as seen. It is
		// not a review: counters, notes, the last verdict and the review cadence stay as they are.
		if (typeof data.request === "string" && typeof data.reply === "string" && data.reply) {
			s.conversation.push({role: "user", text: data.request}, {role: "assistant", text: data.reply});
			s.lastExchangeTurn = Math.max(s.lastExchangeTurn, data.turn);
			s.pending = s.pending.filter((p) => p.turn > data.turn);
		}
		return;
	}
	if (data.kind === "brief") {
		addTimeline(s, data);
		if (data.sent && data.brief) s.briefText = data.brief;
		if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd)) s.spendUsd += data.costUsd;
		if (data.notes) s.notes = data.notes;
		if (typeof data.request === "string" && typeof data.reply === "string" && data.reply && !s.brief) {
			s.brief = {request: data.request, reply: data.reply, inserted: false};
			insertBrief(s);
		}
		return;
	}
	if (data.kind === "review") {
		addTimeline(s, data);
		s.reviews += 1;
		s.lastReviewTurn = data.turn;
		if (typeof data.notes === "string") s.notes = data.notes;
		if (typeof data.request === "string" && typeof data.reply === "string" && data.reply) {
			s.conversation.push({role: "user", text: data.request}, {role: "assistant", text: data.reply});
			s.lastExchangeTurn = data.turn;
			s.lastVerdict = data.action !== "continue" ? {action: data.action, turn: data.turn, delivered: !!data.steered} : undefined;
			s.pending = s.pending.filter((p) => p.turn > data.turn);
		}
		if (typeof data.costUsd === "number" && Number.isFinite(data.costUsd)) s.spendUsd += data.costUsd;
		if (data.steered) {
			if (data.nudge) s.nudges += 1;
			else s.steers += 1;
			if (data.message) s.lastSteer = {text: data.message, turn: data.turn};
		}
	}
}

// Session entries, reduced to the fields used here.
export interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
	message?: {role?: string; content?: unknown; [k: string]: unknown};
}

export function promptText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && typeof b === "object" && (b as {type?: string}).type === "text")
		.map((b) => (b as {text?: string}).text ?? "")
		.join("\n");
}

function isEntryData(v: unknown): v is EntryData {
	if (!v || typeof v !== "object") return false;
	const k = (v as {kind?: unknown}).kind;
	if (k === "goal" || k === "tell") return typeof (v as {text?: unknown}).text === "string";
	if (k === "compact") return typeof (v as {keep?: unknown}).keep === "number";
	if (k === "brief") return typeof (v as {brief?: unknown}).brief === "string";
	if (k === "review") return typeof (v as {turn?: unknown}).turn === "number";
	if (k === "chat") return typeof (v as {turn?: unknown}).turn === "number" && typeof (v as {text?: unknown}).text === "string";
	return false;
}

/**
 * Rebuild state from the active branch (ctx.sessionManager.getBranch()), so resume and /tree
 * keep the overseer conversation, goal, notes and counters. The conversation comes out
 * byte-identical to the live one: human prompts and goal entries are applied with the turn
 * count at their position, and exchanges come from the stored request/reply.
 */
export function rebuildState(entries: readonly BranchEntry[], d: DigestOptions): State {
	const s = newState();
	const turns: {message: TurnMessage; results: ToolResult[]}[] = [];

	for (const e of entries) {
		if (e.type === "message" && e.message) {
			const role = e.message.role;
			if (role === "user") {
				addPrompt(s, promptText(e.message.content));
			} else if (role === "assistant") {
				turns.push({message: e.message as TurnMessage, results: []});
				s.turn = turns.length;
			} else if (role === "toolResult") {
				turns.at(-1)?.results.push(e.message as ToolResult);
			}
		} else if (e.type === "custom" && e.customType === CUSTOM_TYPE && isEntryData(e.data)) {
			applyEntry(s, e.data);
		}
	}

	s.turn = turns.length;
	s.pending = [];
	for (let i = s.lastExchangeTurn; i < turns.length; i++) {
		s.pending.push({turn: i + 1, digest: digestTurn(i + 1, turns[i].message, turns[i].results, d)});
	}
	// lastWriteTurn needs every turn; features only the recent ones.
	for (let i = 0; i < turns.length; i++) {
		const f = turnFeatures(i + 1, turns[i].message, turns[i].results);
		if (i >= turns.length - FEATURES_CAP) addFeatures(s, f);
		else if (f.wrote) s.lastWriteTurn = f.turn;
	}
	return s;
}
