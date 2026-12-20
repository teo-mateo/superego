// Call the overseer through pi's model registry, with a timeout. Never throws (fail open).

import {splitModel} from "./config.ts";
import type {ConvMessage} from "./conversation.ts";

/** The slice of ctx.modelRegistry used here. */
export interface JudgeRegistry {
	find(provider: string, id: string): unknown;
	complete(model: unknown, context: {systemPrompt: string; messages: unknown[]; tools?: readonly unknown[]}, options: {maxTokens?: number; signal?: AbortSignal}): Promise<any>;
}

export interface JudgeTools {
	defs: readonly {name: string; description: string; parameters: Record<string, unknown>}[];
	run(name: string, args: unknown): {text: string; isError: boolean};
	/** Model calls that may end in tool calls; the next one must answer. */
	maxRounds: number;
}

export interface JudgeOptions {
	/** Per model call; with tools, each round gets its own timeout. */
	timeoutMs: number;
	maxTokens: number;
	signal?: AbortSignal;
	tools?: JudgeTools;
}

export interface ToolCallRecord {
	name: string;
	args: unknown;
	chars: number;
	isError: boolean;
}

export const TOOL_BUDGET_NOTE = "[superego] No more tool calls: you have used your tool budget. Reply now with your final answer.";

export interface JudgeResult {
	text: string;
	ms: number;
	stopReason?: string;
	usage?: {input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number};
	costUsd: number;
	/** Set when no usable text came back; the caller treats this as "continue". */
	error?: string;
	/** Tool calls the overseer made, in order (only with JudgeOptions.tools). */
	toolCalls?: ToolCallRecord[];
	/** Model calls made (1 without tools). */
	rounds?: number;
}

const ZERO_USAGE = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}};

/** pi message shapes for the overseer conversation (shape verified against mistral-conversations). */
export function toPiMessages(messages: readonly ConvMessage[], model: any, timestamp = Date.now()): unknown[] {
	return messages.map((m) =>
		m.role === "user"
			? {role: "user", content: m.text, timestamp}
			: {role: "assistant", content: [{type: "text", text: m.text}], api: model?.api, provider: model?.provider, model: model?.id, usage: ZERO_USAGE, stopReason: "stop", timestamp},
	);
}

/** The overseer's context window in tokens, if the registry knows the model. */
export function overseerContextWindow(registry: JudgeRegistry | undefined, spec: string): number | undefined {
	const parsed = splitModel(spec);
	if (!parsed || !registry) return undefined;
	try {
		const w = (registry.find(parsed.provider, parsed.id) as {contextWindow?: unknown} | undefined)?.contextWindow;
		return typeof w === "number" && w > 0 ? w : undefined;
	} catch {
		return undefined;
	}
}

export async function judge(registry: JudgeRegistry, spec: string, systemPrompt: string, messages0: readonly ConvMessage[], o: JudgeOptions, now = Date.now): Promise<JudgeResult> {
	const t0 = now();
	const done = (r: Omit<JudgeResult, "ms">): JudgeResult => ({...r, ms: now() - t0});

	const parsed = splitModel(spec);
	if (!parsed) return done({text: "", costUsd: 0, error: `bad overseer model spec: "${spec}"`});
	let model: unknown;
	try {
		model = registry.find(parsed.provider, parsed.id);
	} catch {}
	if (!model) return done({text: "", costUsd: 0, error: `overseer model not found: ${spec}`});

	const ac = new AbortController();
	const onParent = () => ac.abort();
	if (o.signal?.aborted) return done({text: "", costUsd: 0, error: "aborted"});
	o.signal?.addEventListener("abort", onParent, {once: true});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const once = (messages: unknown[], withTools: boolean) => {
		clearTimeout(timer);
		const timeout = new Promise<"timeout">((r) => {
			timer = setTimeout(() => {
				ac.abort();
				r("timeout");
			}, o.timeoutMs);
		});
		const ctx = withTools && o.tools ? {systemPrompt, messages, tools: o.tools.defs} : {systemPrompt, messages};
		return Promise.race([registry.complete(model, ctx, {maxTokens: o.maxTokens, signal: ac.signal}), timeout]);
	};

	let costUsd = 0;
	const usage = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0};
	const toolCalls: ToolCallRecord[] = [];
	let rounds = 0;
	const extra = () => (o.tools ? {toolCalls, rounds} : {});
	try {
		const messages = toPiMessages(messages0, model);
		for (;;) {
			rounds++;
			const msg: any = await once(messages, !!o.tools);
			if (msg === "timeout") return done({text: "", costUsd, usage, error: `timeout after ${o.timeoutMs} ms${rounds > 1 ? ` (round ${rounds})` : ""}`, ...extra()});
			costUsd += Number(msg?.usage?.cost?.total ?? 0) || 0;
			for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += Number(msg?.usage?.[k] ?? 0) || 0;

			const blocks: {type?: string; text?: string}[] = Array.isArray(msg?.content) ? msg.content : [];
			const calls = blocks.filter((b: any) => b?.type === "toolCall") as any[];
			if (o.tools && calls.length && msg?.stopReason !== "error" && msg?.stopReason !== "aborted") {
				const over = rounds > o.tools.maxRounds;
				if (rounds > o.tools.maxRounds + 1) return done({text: "", costUsd, usage, stopReason: msg?.stopReason, error: `still calling tools after ${o.tools.maxRounds} rounds`, ...extra()});
				messages.push(msg);
				for (const c of calls) {
					const out = over ? {text: TOOL_BUDGET_NOTE, isError: true} : o.tools.run(String(c.name ?? ""), c.arguments);
					const last = !over && rounds === o.tools.maxRounds;
					const text = last ? `${out.text}\n\n${TOOL_BUDGET_NOTE}` : out.text;
					if (!over) toolCalls.push({name: String(c.name ?? ""), args: c.arguments, chars: out.text.length, isError: out.isError});
					messages.push({role: "toolResult", toolCallId: c.id, toolName: c.name, content: [{type: "text", text}], isError: out.isError, timestamp: Date.now()});
				}
				continue;
			}

			const text = blocks
				.filter((b) => b?.type === "text")
				.map((b) => b.text ?? "")
				.join("")
				.trim();
			const base = {text, stopReason: msg?.stopReason, usage: o.tools ? usage : msg?.usage, costUsd, ...extra()};
			if (msg?.stopReason === "error" || msg?.stopReason === "aborted") {
				return done({...base, error: `${msg.stopReason}${msg.errorMessage ? `: ${msg.errorMessage}` : ""}`});
			}
			if (!text) {
				const thinking = blocks.filter((b: any) => b?.type === "thinking").reduce((n, b: any) => n + String(b.thinking ?? "").length, 0);
				const where = thinking ? ` (${thinking} chars of reasoning, no answer)` : "";
				return done({...base, error: msg?.stopReason === "length" ? `hit maxTokens (${o.maxTokens}) before answering${where}` : `empty reply${where}`});
			}
			return done(base);
		}
	} catch (e) {
		return done({text: "", costUsd, error: ac.signal.aborted && o.signal?.aborted ? "aborted" : String((e as Error)?.message ?? e), ...extra()});
	} finally {
		clearTimeout(timer);
		o.signal?.removeEventListener("abort", onParent);
	}
}
