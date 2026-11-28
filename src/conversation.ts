// The overseer conversation (PLAN.md §5.3): message type, the context-window fallback and a
// hash for checking that live and rebuilt conversations match. Pure.

import {createHash} from "node:crypto";

import {elideMiddle} from "./digest.ts";
import {type ReviewMessage, reviewMessage, TRANSCRIPT_TAG} from "./prompt.ts";

/** Renders the new message: a review by default, or a chat (prompt.ts chatMessage). */
export type RenderMessage = (r: ReviewMessage) => string;

export interface ConvMessage {
	role: "user" | "assistant";
	text: string;
}

/** Rough token estimate used for the context budget. Errs on the large side for English and code. */
export const CHARS_PER_TOKEN = 3;
/** Tokens kept free besides maxTokens, for message framing and estimate error. */
export const CONTEXT_MARGIN_TOKENS = 4096;
/** Human messages are elided to this length in fallback step 3. */
export const HUMAN_ELIDE_CHARS = 2000;

/** Character budget for the messages of one request, or Infinity when the window is unknown. */
export function budgetChars(contextWindow: number | undefined, maxTokens: number, systemPrompt: string): number {
	if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return Number.POSITIVE_INFINITY;
	return Math.max(0, (contextWindow - maxTokens - CONTEXT_MARGIN_TOKENS) * CHARS_PER_TOKEN - systemPrompt.length);
}

export function conversationChars(messages: readonly ConvMessage[]): number {
	return messages.reduce((n, m) => n + m.text.length, 0);
}

export function conversationHash(messages: readonly ConvMessage[]): string {
	const h = createHash("sha256");
	for (const m of messages) h.update(`${m.role}\u0000${m.text.length}\u0000${m.text}\u0000`);
	return h.digest("hex").slice(0, 16);
}

export function exchangeCount(messages: readonly ConvMessage[]): number {
	return messages.filter((m) => m.role === "assistant").length;
}

export interface Shrink {
	/** Old review messages whose transcript body was replaced. */
	oldReviews: number;
	/** Digests dropped from the start of the new review message. */
	newDigests: number;
	/** Human messages elided in the middle. */
	human: number;
	/** Still over budget after every step; sent anyway. */
	overBudget: boolean;
	beforeChars: number;
	afterChars: number;
}

export interface Fitted {
	/** The messages to send: history (possibly shrunk) plus the new review message. */
	messages: ConvMessage[];
	/** The new review message in full, as stored in the conversation and the entry. */
	request: string;
	shrunk?: Shrink;
}

/** Header of a stored review or chat message (prompt.ts reviewHeader, chatHeader). */
const REVIEW_HEAD = /^(?:REVIEW|CHAT) \d+ · (no new turns|turns? [^·\n]+?) · current turn/;
const OPEN = `<${TRANSCRIPT_TAG}>\n`;
const CLOSE = `\n</${TRANSCRIPT_TAG}>`;

export function omittedNote(range: string): string {
	return `[digests of ${range} omitted to fit the overseer's context window]`;
}

/** Replace the transcript body of a stored review message; undefined if it is not one or has nothing to drop. */
function dropBody(text: string): string | undefined {
	const head = REVIEW_HEAD.exec(text);
	if (!head) return undefined;
	const a = text.indexOf(OPEN);
	const b = text.lastIndexOf(CLOSE);
	if (a < 0 || b < a) return undefined;
	const note = omittedNote(head[1]);
	if (text.slice(a + OPEN.length, b) === note) return undefined;
	return text.slice(0, a + OPEN.length) + note + text.slice(b);
}

function digestTurnNo(d: string): number | undefined {
	const m = /^--- turn (\d+) ---/.exec(d);
	return m ? Number(m[1]) : undefined;
}

/**
 * Build the request for a new review and fit it into the budget. The stored conversation is
 * never changed; only the returned messages are shrunk, deterministically, in the order of
 * PLAN.md §5.3. Never throws and never refuses: past the last step the request goes out as is.
 */
export function fitRequest(history: readonly ConvMessage[], review: ReviewMessage, budget: number, render: RenderMessage = reviewMessage): Fitted {
	const request = render(review);
	const msgs: ConvMessage[] = [...history.map((m) => ({...m})), {role: "user", text: request}];
	const beforeChars = conversationChars(msgs);
	if (beforeChars <= budget) return {messages: msgs, request};

	let size = beforeChars;
	const last = msgs.length - 1;
	const shrink: Shrink = {oldReviews: 0, newDigests: 0, human: 0, overBudget: false, beforeChars, afterChars: 0};
	const set = (i: number, text: string) => {
		size += text.length - msgs[i].text.length;
		msgs[i] = {...msgs[i], text};
	};

	// 1. Oldest review messages lose their transcript body; headers and verdicts stay.
	for (let i = 0; i < last && size > budget; i++) {
		if (msgs[i].role !== "user") continue;
		const t = dropBody(msgs[i].text);
		if (t !== undefined) {
			set(i, t);
			shrink.oldReviews += 1;
		}
	}

	// 2. The new message keeps only its newest digests (at least one).
	let digests = [...review.digests];
	while (size > budget && digests.length > 1) {
		digests = digests.slice(1);
		const dropped = review.digests.length - digests.length;
		const first = digestTurnNo(review.digests[0]);
		const lastDropped = digestTurnNo(review.digests[dropped - 1]);
		const range = first !== undefined && lastDropped !== undefined ? (first === lastDropped ? `turn ${first}` : `turns ${first}–${lastDropped}`) : `${dropped} earlier turns`;
		set(last, render({...review, digests, omittedNote: omittedNote(range)}));
		shrink.newDigests = dropped;
	}

	// 3. Old human messages are elided in the middle.
	for (let i = 0; i < last && size > budget; i++) {
		const m = msgs[i];
		if (m.role !== "user" || REVIEW_HEAD.test(m.text) || m.text.length <= HUMAN_ELIDE_CHARS) continue;
		set(i, elideMiddle(m.text, HUMAN_ELIDE_CHARS));
		shrink.human += 1;
	}

	// 4. Send anyway; the provider error, if any, fails open.
	shrink.overBudget = size > budget;
	shrink.afterChars = size;
	return {messages: msgs, request, shrunk: shrink};
}
