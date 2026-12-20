// M0 spike: checks the pi boundary behaviour superego depends on (PLAN.md §4).
// Kept as a smoke test. Load explicitly: pi -e superego/spike ...
//
// Env:
//   SG_SPIKE_LOG       JSONL output (default ./superego-spike.jsonl)
//   SG_SPIKE_OVERSEER  provider/model-id for the one complete() call (optional)
//   SG_SPIKE_MAX_TOKENS overseer maxTokens; reasoning models spend it on thinking first (default 4096)
//   SG_SPIKE_DELAY_MS  extra await inside turn_end, to show handlers are awaited (default 5000)

import fs from "node:fs";

import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

const LOG = process.env.SG_SPIKE_LOG ?? "superego-spike.jsonl";
const DELAY = Number(process.env.SG_SPIKE_DELAY_MS ?? 5000);
const OVERSEER = process.env.SG_SPIKE_OVERSEER ?? "";
const MAX_TOKENS = Number(process.env.SG_SPIKE_MAX_TOKENS ?? 4096);

export const STEER_TEXT = "[superego-spike] In your next reply, include the word PINEAPPLE.";
export const SETTLE_TEXT = "[superego-spike] Before you stop, reply with the single word MANGO.";

function log(kind: string, data: Record<string, unknown> = {}): void {
	fs.appendFileSync(LOG, `${JSON.stringify({t: Date.now(), kind, ...data})}\n`);
}

function blockTypes(msg: any): string[] {
	return Array.isArray(msg?.content) ? msg.content.map((b: any) => b?.type) : [typeof msg?.content];
}

function textOf(msg: any): string {
	if (typeof msg?.content === "string") return msg.content;
	return (msg?.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("");
}

export default function (pi: ExtensionAPI) {
	let steered = false;
	let settled = false;
	let judged = false;

	pi.on("session_start", async (event: any, ctx: any) => {
		log("session_start", {reason: event.reason, mode: ctx.mode, hasUI: ctx.hasUI, model: ctx.model?.id});
	});

	pi.on("before_agent_start", async (event: any) => {
		log("before_agent_start", {messageType: event.messageType, prompt: event.prompt});
	});

	// What the model is actually sent: proves whether the injected message reached the request.
	pi.on("context", async (event: any) => {
		const tail = (event.messages ?? []).slice(-3).map((m: any) => ({
			role: m.role,
			customType: m.customType,
			text: textOf(m).slice(0, 120),
		}));
		log("context", {n: event.messages?.length, tail});
	});

	pi.on("message_end", async (event: any) => {
		const m = event.message;
		log("message_end", {role: m?.role, customType: m?.customType, blocks: blockTypes(m), text: textOf(m).slice(0, 200)});
	});

	pi.on("turn_end", async (event: any, ctx: any) => {
		const blocks = blockTypes(event.message);
		const thinking = (event.message?.content ?? [])
			.filter((b: any) => b?.type === "thinking")
			.map((b: any) => b.thinking ?? "")
			.join("");
		log("turn_end", {
			turnIndex: event.turnIndex,
			outcome: event.outcome,
			toolResults: event.toolResults?.length ?? 0,
			blocks,
			thinkingChars: thinking.length,
			hasSignal: !!ctx.signal,
			contextUsage: ctx.getContextUsage?.() ?? null,
		});

		if (!judged && OVERSEER) {
			judged = true;
			const slash = OVERSEER.indexOf("/");
			const model = ctx.modelRegistry.find(OVERSEER.slice(0, slash), OVERSEER.slice(slash + 1));
			const t0 = Date.now();
			try {
				if (!model) throw new Error(`overseer not found: ${OVERSEER}`);
				const msg = await ctx.modelRegistry.complete(
					model,
					{
						systemPrompt: 'Reply with JSON only: {"action":"continue","reason":"<5 words>"}',
						messages: [{role: "user", content: "Worker ran ls. Verdict?", timestamp: Date.now()}],
					},
					{maxTokens: MAX_TOKENS, signal: ctx.signal},
				);
				log("complete", {ms: Date.now() - t0, stopReason: msg?.stopReason, blocks: blockTypes(msg), error: msg?.errorMessage, text: textOf(msg), usage: msg?.usage});
			} catch (e: any) {
				log("complete_error", {ms: Date.now() - t0, error: String(e?.message ?? e)});
			}
		}

		if (steered || event.outcome !== "completed" || (event.toolResults?.length ?? 0) === 0) return;
		steered = true;
		const t0 = Date.now();
		await new Promise((r) => setTimeout(r, DELAY));
		log("turn_end_inject", {turnIndex: event.turnIndex, waitedMs: Date.now() - t0});
		return {
			entries: [
				...event.entries,
				{type: "custom", customType: "superego-spike", data: {turnIndex: event.turnIndex}},
				{type: "custom_message", customType: "superego-spike", content: STEER_TEXT, display: true},
			],
			continue: true,
		};
	});

	pi.on("agent_before_settle", async (event: any) => {
		log("agent_before_settle", {outcome: event.outcome, already: settled});
		if (settled || event.outcome !== "completed") return;
		settled = true;
		return {
			entries: [...event.entries, {type: "custom_message", customType: "superego-spike", content: SETTLE_TEXT, display: true}],
			continue: true,
		};
	});

	pi.on("agent_settled", async (event: any) => {
		log("agent_settled", {aborted: event.aborted});
	});
}
