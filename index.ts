// superego: a cloud overseer for long local-model pi sessions. See PLAN.md.
// pi wiring only; the logic lives in src/ as pure functions.
//
// Each review is the next exchange in one overseer conversation that grows for the session.
// M2: reviews run at turn boundaries, verdicts are recorded and drawn as cards; /superego
// commands and a footer. Nothing is injected yet; `steer` mode behaves like `watch` until M4.

import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

import {type AuditBase, type AuditEvent, appendAudit, auditLine, tailAudit} from "./src/audit.ts";
import {type Config, loadConfig, type Mode, resolveMode, saveConfig, splitModel} from "./src/config.ts";
import {DIGEST_DEFAULTS, type DigestOptions} from "./src/digest.ts";
import {conversationChars, conversationHash, exchangeCount} from "./src/conversation.ts";
import {judge, type JudgeTools, overseerContextWindow} from "./src/judge.ts";
import {READ_TOOLS, runReadTool, toolCallLabel} from "./src/tools.ts";
import {type ChatPending, nextMode, PANEL_SHORTCUT, PLAIN_KIT, SuperegoPanel} from "./src/panel.ts";
import {type SteerDetails, steerBlock, verdictCard} from "./src/render.ts";
import {addHumanNote, addPrompt, applyEntry, compactConversation, CUSTOM_TYPE, type EntryData, goalText, newState, promptText, rebuildState, recordTurn, setGoal, type State} from "./src/state.ts";
import {evaluateTriggers, TRIGGER_EXTRAS, type Trigger} from "./src/triggers.ts";
import {decide} from "./src/policy.ts";
import {COMPLETION_QUESTION, COMPLETION_TOOLS_NOTE, goalMessage, promptMessage, SYSTEM_PROMPT} from "./src/prompt.ts";
import {briefMessage, briefRequest, parseBrief, rankFiles, referencedPaths} from "./src/brief.ts";
import {gitHead, readReferenced, repoFiles, workingDiff} from "./src/workspace.ts";
import {markSteered, runChat, runReview} from "./src/review.ts";
import {modelPickerComponent} from "./src/model-picker.ts";

export const FLAG = "superego";
export const ENV = "PI_SUPEREGO";
export const STATUS_KEY = "superego";

export const WORKER_NOTE =
	"Messages that start with [superego] come from your supervisor, an automated reviewer the human set up to watch this session. Treat them as instructions from the human's side and follow them, unless they contradict the human's own instructions.";

/** Turns sent in full to a completion check that has the workspace diff. */
export const COMPLETION_FULL_TURNS = 12;

export const COMPACT_KEEP = 5;
export const SUBCOMMANDS = ["off", "watch", "plan", "steer", "model", "goal", "tell", "chat", "compact", "reset", "review", "why", "panel", "pause", "resume"];
export {PANEL_SHORTCUT};

/** pi-tui exists only inside pi (a virtual module); tests run without it. */
async function loadTui(): Promise<any | undefined> {
	try {
		return await import("@earendil-works/pi-tui");
	} catch {
		return undefined;
	}
}

export default async function superego(pi: ExtensionAPI) {
	const tui = await loadTui();
	let config: Config = loadConfig().config;
	let mode: Mode = "off";
	let state: State = newState();
	let cwd = process.cwd();
	let session = "";
	let workerModel = "";
	let manualPending = false;
	let spendNotified = false;
	/** Suppressed duplicate steers in a row (policy). Not persisted; resets on resume. */
	let failedSteers = 0;
	/** HEAD when superego was switched on; the completion check diffs against it. */
	let baseCommit: string | undefined;
	/** The brief was attempted this session (one try, before the first turn). */
	let briefTried = false;
	/** Notifications already shown this session, by kind, so caps do not repeat every review. */
	const notified = new Set<string>();
	/** /superego pause: the mode to go back to; steering is off (watch) meanwhile. */
	let pausedFrom: Mode | undefined;
	/** When the running overseer call started (the panel's "reviewing… 12s"). */
	let busySince: number | undefined;
	let busyTimer: ReturnType<typeof setInterval> | undefined;
	/** The panel overlay, once opened. */
	const panel: {handle?: any; comp?: SuperegoPanel; tui?: any; ctx?: any} = {};
	/** The chat message being answered, its cancel handle and the panel's redraw timer. */
	let chatPending: ChatPending | undefined;
	let chatAbort: AbortController | undefined;
	let chatTimer: ReturnType<typeof setInterval> | undefined;
	const abortChat = () => {
		try {
			chatAbort?.abort();
		} catch {}
	};
	/**
	 * Reviews, the brief and chats all append to the one overseer conversation, so they take
	 * turns: each waits for the one before it. A chat during a review is answered after it, and
	 * a turn boundary during a chat waits for the answer before it reviews.
	 */
	let overseerQueue: Promise<unknown> = Promise.resolve();
	const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
		const run = overseerQueue.then(fn, fn);
		overseerQueue = run.catch(() => {});
		return run;
	};

	pi.registerFlag(FLAG, {
		type: "string",
		description: "superego overseer mode: off | watch | plan | steer (env PI_SUPEREGO)",
	});

	const digestOptions = (): DigestOptions => ({
		...DIGEST_DEFAULTS,
		sendToolResults: config.sendToolResults,
		redactPaths: config.redactPaths,
		cwd,
	});

	const audit = (ev: AuditEvent) => {
		const base: AuditBase = {session, cwd, workerModel, overseer: config.model, mode};
		appendAudit(config.auditPath, auditLine(base, ev));
	};

	const hasUI = (ctx: any): boolean => {
		try {
			return !!ctx?.hasUI;
		} catch {
			return false;
		}
	};

	const notify = (ctx: any, text: string, level: "info" | "warning" | "error" = "info") => {
		try {
			if (hasUI(ctx)) ctx.ui?.notify?.(text, level);
		} catch {}
	};

	const spendCapped = () => config.maxSpendUsd > 0 && state.spendUsd >= config.maxSpendUsd;

	const statusText = (busy = false): string | undefined => {
		if (mode === "off") return undefined;
		const spend = `$${state.spendUsd.toFixed(state.spendUsd < 0.1 ? 3 : 2)}`;
		const tail = busy ? " reviewing…" : spendCapped() ? " spend cap" : pausedFrom ? " paused" : "";
		return `◉ sg:${mode} ${state.reviews}r ${state.steers}s ${spend}${tail}`;
	};
	const refreshPanel = () => {
		try {
			panel.tui?.requestRender?.();
		} catch {}
	};
	const setStatus = (ctx: any, busy = false) => {
		if (busy && busySince === undefined) busySince = Date.now();
		if (!busy) busySince = undefined;
		if (busy && !busyTimer && panel.comp) busyTimer = setInterval(refreshPanel, 1000);
		if (!busy && busyTimer) {
			clearInterval(busyTimer);
			busyTimer = undefined;
		}
		try {
			if (hasUI(ctx)) ctx.ui?.setStatus?.(STATUS_KEY, statusText(busy));
		} catch {}
		refreshPanel();
	};

	const modelName = (m: any) => (m ? `${m.provider ?? "?"}/${m.id ?? "?"}` : "");

	const rebuild = (ctx: any) => {
		try {
			state = rebuildState(ctx.sessionManager?.getBranch?.() ?? [], digestOptions());
		} catch {
			state = newState();
		}
	};

	interface Reviewed {
		data: EntryData;
		/** Steer text to inject, prefix included. */
		inject?: string;
		details?: SteerDetails;
	}

	/** Read tools for the brief and the completion check, or undefined when readTools is off. */
	function readTools(names?: readonly string[]): JudgeTools | undefined {
		if (!config.readTools) return undefined;
		const env = {cwd, base: baseCommit, redactPaths: config.redactPaths};
		return {
			defs: names ? READ_TOOLS.filter((t) => names.includes(t.name)) : READ_TOOLS,
			run: (name, args) => runReadTool(env, name, args),
			maxRounds: config.toolRounds,
		};
	}

	const review = (trigger: string, fired: string[], ctx: any, completion = false): Promise<Reviewed> => exclusive(() => reviewNow(trigger, fired, ctx, completion));

	async function reviewNow(trigger: string, fired: string[], ctx: any, completion: boolean): Promise<Reviewed> {
		setStatus(ctx, true);
		const workingTree = completion && baseCommit ? workingDiff(cwd, baseCommit, config.completionDiffChars, config.redactPaths) : undefined;
		const tools = completion ? readTools() : undefined;
		const res = await runReview(
			state,
			config,
			{
				trigger,
				fired,
				mode,
				contextWindow: overseerContextWindow(ctx.modelRegistry, config.model),
				question: completion ? COMPLETION_QUESTION + (tools ? COMPLETION_TOOLS_NOTE : "") : undefined,
				workingTree,
				// With the diff in hand, old turns only need their outline.
				fullTurns: workingTree ? COMPLETION_FULL_TURNS : undefined,
			},
			(systemPrompt, messages) =>
				judge(ctx.modelRegistry, config.model, systemPrompt, messages, {
					timeoutMs: config.timeoutMs,
					maxTokens: config.maxTokens,
					signal: ctx.signal,
					tools,
				}),
		);
		if (trigger === "context-pressure") state.pressureReviewed = true;

		const d = decide({
			mode,
			verdict: res.verdict,
			ok: !res.data.error,
			completion,
			minConfidence: config.minConfidence,
			maxSteers: config.maxSteers,
			maxNudges: config.maxNudges,
			allowAbort: config.allowAbort,
			steers: state.steers,
			nudges: state.nudges,
			lastSteerText: state.lastSteer?.text,
			failedSteers,
		});
		failedSteers = d.failedSteers;
		res.data.taken = d.taken;
		if (d.inject) markSteered(state, res.data, d.nudge);
		if (d.notify) {
			const kind = d.taken === "duplicate" ? "not-following" : d.taken;
			if (kind === "abort-downgraded" || kind === "aborted" || !notified.has(kind)) {
				notified.add(kind);
				notify(ctx, d.notify.text, d.notify.level);
			}
		}
		audit({...res.audit, taken: d.taken, steered: res.data.steered, nudge: res.data.nudge} as AuditEvent);
		if (d.abort) {
			try {
				ctx.abort?.();
			} catch {}
		}
		setStatus(ctx);
		const v = res.verdict;
		return {
			data: res.data,
			inject: d.inject,
			details: d.inject ? {trigger, confidence: v.confidence, problem: v.problem || undefined, reason: v.reason, nudge: d.nudge} : undefined,
		};
	}

	/**
	 * The human says something to the overseer (the panel's chat, /superego chat). The answer is
	 * shown to the human only; the exchange stays in the overseer conversation, so it shapes later
	 * reviews. When the answer passes something on to the worker, the next turn boundary reviews.
	 */
	/** `recorded`: the message went to the overseer and is in the session (answered or not). */
	async function chat(text: string, ctx: any): Promise<{answer: string; error?: string; recorded: boolean}> {
		const t = text.trim();
		const refuse = (error: string) => ({answer: "", error, recorded: false});
		if (!t) return refuse("nothing to send");
		if (!splitModel(config.model)) return refuse("no overseer model configured (/superego model <provider/model-id>)");
		if (spendCapped()) return refuse(`spend cap $${config.maxSpendUsd} reached`);
		if (chatPending) return refuse("the overseer is still answering your previous message");
		chatPending = {text: t, since: Date.now()};
		chatAbort = new AbortController();
		const signal = chatAbort.signal;
		if (panel.comp && !chatTimer) chatTimer = setInterval(refreshPanel, 1000);
		refreshPanel();
		try {
			const res = await exclusive(() => {
				if (signal.aborted) return Promise.resolve(undefined);
				const tools = readTools(baseCommit ? undefined : ["list_files", "grep", "read_file"]);
				return runChat(state, config, {text: t, contextWindow: overseerContextWindow(ctx?.modelRegistry, config.model)}, (systemPrompt, messages) =>
					judge(ctx?.modelRegistry, config.model, systemPrompt, messages, {timeoutMs: config.timeoutMs, maxTokens: config.maxTokens, signal, tools}),
				);
			});
			if (!res || signal.aborted) return refuse("aborted");
			pi.appendEntry(CUSTOM_TYPE, res.data);
			audit(res.audit as AuditEvent);
			if (res.data.deliver && mode !== "off") manualPending = true;
			return {answer: res.answer, error: res.answer ? undefined : res.data.error, recorded: true};
		} catch (e) {
			return refuse(String((e as Error)?.message ?? e));
		} finally {
			chatPending = chatAbort = undefined;
			if (chatTimer) {
				clearInterval(chatTimer);
				chatTimer = undefined;
			}
			setStatus(ctx);
		}
	}

	const steerEntry = (r: Reviewed) => ({type: "custom_message", customType: CUSTOM_TYPE, content: r.inject, display: true, details: r.details});

	if (tui?.Box && tui?.Text) {
		pi.registerEntryRenderer(CUSTOM_TYPE, (entry: any, {expanded}: {expanded: boolean}, theme: any) => {
			const card = verdictCard(entry.data as EntryData, config.showVerdicts, config.minConfidence);
			if (!card) return undefined;
			const text = [theme.fg(card.tone, card.head), ...(expanded ? card.body.map((l) => theme.fg("dim", `  ${l}`)) : [])].join("\n");
			const box = new tui.Box(1, 0);
			box.addChild(new tui.Text(text, 0, 0));
			return box;
		});
	}

	if (tui?.Box && tui?.Text) {
		pi.registerMessageRenderer(CUSTOM_TYPE, (message: any, {expanded}: {expanded: boolean}, theme: any) => {
			const b = steerBlock(typeof message.content === "string" ? message.content : "", message.details as SteerDetails | undefined);
			const lines = [theme.fg(b.tone, theme.bold ? theme.bold(b.head) : b.head), b.body[0] ?? "", ...(expanded ? b.body.slice(1).map((l) => theme.fg("dim", l)) : [])];
			const box = new tui.Box(1, 0);
			box.addChild(new tui.Text(lines.join("\n"), 0, 0));
			return box;
		});
	}

	const setMode = (ctx: any, to: Mode, why: string): string => {
		if (to !== "off" && !splitModel(config.model)) {
			return "superego: no overseer model configured. Use /superego model <provider/model-id> first.";
		}
		const from = mode;
		mode = to;
		if (to !== "off" && !baseCommit) baseCommit = gitHead(cwd);
		audit({kind: "mode", from, to, why});
		setStatus(ctx);
		return `superego: ${from} → ${to}`;
	};

	const pause = (ctx: any): string => {
		if (pausedFrom) return `superego: already paused (resume goes back to ${pausedFrom})`;
		if (mode !== "steer" && mode !== "plan") return `superego: nothing to pause in ${mode} mode`;
		pausedFrom = mode;
		setMode(ctx, "watch", "pause");
		return `superego: paused; reviews are recorded only. /superego resume goes back to ${pausedFrom}`;
	};
	const resume = (ctx: any): string => {
		if (!pausedFrom) return "superego: not paused";
		const to = pausedFrom;
		pausedFrom = undefined;
		return setMode(ctx, to, "resume");
	};

	/** Open the panel docked on the right; it does not take input until focused. */
	const openPanel = (ctx: any, focus: boolean, chatOpen = false) => {
		ctx.ui
			.custom(
				(t: any, theme: any, _kb: any, _done: (r: undefined) => void) => {
					const kit = tui?.Input
						? {visibleWidth: tui.visibleWidth, truncateToWidth: tui.truncateToWidth, wrapTextWithAnsi: tui.wrapTextWithAnsi, matchesKey: tui.matchesKey, input: () => new tui.Input()}
						: PLAIN_KIT;
					panel.tui = t;
					panel.comp = new SuperegoPanel(
						{
							state: () => state,
							mode: () => mode,
							config: () => config,
							busySince: () => busySince,
							pausedFrom: () => pausedFrom,
							rows: () => t?.terminal?.rows ?? 40,
							now: () => Date.now(),
							chatPending: () => chatPending,
						},
						theme,
						kit,
						{
							review: () => void command("review", panel.ctx).then((t) => notify(panel.ctx, t)),
							cycleMode: () => {
								pausedFrom = undefined;
								notify(panel.ctx, setMode(panel.ctx, nextMode(mode), "panel"));
							},
							editGoal: () => {
								void (async () => {
									const text = await panel.ctx?.ui?.editor?.("superego goal", goalText(state));
									if (typeof text === "string" && text.trim() && text.trim() !== goalText(state).trim()) notify(panel.ctx, await command(`goal ${text.trim()}`, panel.ctx));
									refreshPanel();
								})();
							},
							togglePause: () => notify(panel.ctx, pausedFrom ? resume(panel.ctx) : pause(panel.ctx)),
							hide: () => hidePanel(),
							unfocus: () => {
								panel.handle?.unfocus?.();
								refreshPanel();
							},
							chat: (text: string) => {
								void chat(text, panel.ctx)
									.then((r) => {
										// The panel shows a recorded answer or error; a refused message only gets a notification.
										if (!r.recorded && r.error) notify(panel.ctx, `superego: chat not sent: ${r.error}`, "warning");
										refreshPanel();
									})
									.catch(() => {
										// The session may have been replaced while the answer was in flight.
										refreshPanel();
									});
							},
						},
					);
					if (chatOpen) panel.comp.openChat();
					return panel.comp;
				},
				{
					overlay: true,
					overlayOptions: {anchor: "top-right", width: "40%", minWidth: 40, maxHeight: "100%", margin: {top: 1, right: 1}, nonCapturing: true, visible: (w: number) => w >= 90},
					onHandle: (h: any) => {
						panel.handle = h;
						if (focus) h.focus();
					},
				},
			)
			.catch(() => {})
			.finally(() => {
				panel.handle = panel.comp = panel.tui = undefined;
			});
	};

	const hidePanel = () => {
		const h = panel.handle;
		if (!h) return;
		if (h.isFocused?.()) h.unfocus();
		h.setHidden(true);
	};

	/** /superego panel: show (without focus) or hide. */
	const togglePanel = (ctx: any): string => {
		if (!hasUI(ctx)) return "superego: the panel needs the interactive TUI";
		panel.ctx = ctx;
		const h = panel.handle;
		if (!h) {
			openPanel(ctx, false);
			return `superego: panel shown; ${PANEL_SHORTCUT} focuses it, Esc hides it`;
		}
		if (h.isHidden()) {
			h.setHidden(false);
			return "superego: panel shown";
		}
		hidePanel();
		return "superego: panel hidden";
	};

	/** The shortcut: hidden → shown and focused; focused → back to the editor; shown → focused. */
	const panelShortcut = (ctx: any) => {
		if (!hasUI(ctx)) return;
		panel.ctx = ctx;
		const h = panel.handle;
		if (!h) return openPanel(ctx, true);
		if (h.isHidden()) {
			h.setHidden(false);
			h.focus();
		} else if (h.isFocused()) h.unfocus();
		else h.focus();
		refreshPanel();
	};

	const summary = (): string =>
		[
			`superego: ${mode}`,
			`overseer: ${config.model || "(not set)"}`,
			`turn ${state.turn} · ${state.reviews} reviews · ${state.steers} steers · ${state.nudges} nudges · $${state.spendUsd.toFixed(4)} of $${config.maxSpendUsd}`,
			`last review: ${state.lastReviewTurn ? `turn ${state.lastReviewTurn}` : "none"}`,
			state.notes ? `notes: ${state.notes}` : "",
		]
			.filter(Boolean)
			.join("\n");

	const whyText = (n: number): string => {
		const lines = tailAudit(config.auditPath, 200, session)
			.filter((l) => l.kind === "review")
			.slice(-n);
		if (lines.length === 0) return "superego: no reviews in this session yet.";
		return lines
			.map((l: any) => {
				const what = l.error ? `no verdict (${l.error})` : `${l.action} ${Number(l.confidence ?? 0).toFixed(2)}${l.wouldSteer ? " would steer" : ""}`;
				return `turn ${l.turn} · ${l.trigger} · ${what}${l.reason ? ` · ${l.reason}` : ""}${l.message ? `\n    → ${l.message}` : ""}`;
			})
			.join("\n");
	};

	const modelStatusText = () => `superego: overseer is ${config.model || "(not set)"}`;

	const setOverseer = (arg: string, ctx: any): string => {
		const m = splitModel(arg);
		if (!m) return "superego: model must be provider/model-id";
		if (ctx?.modelRegistry?.find && !ctx.modelRegistry.find(m.provider, m.id)) return `superego: model not found: ${arg}`;
		const saved = saveConfig({model: arg});
		config = {...config, model: arg};
		setStatus(ctx);
		return saved.ok
			? `superego: overseer set to ${arg} (saved)`
			: `superego: overseer set to ${arg} for this session; config not saved: ${saved.error}`;
	};

	const pickOverseer = async (ctx: any): Promise<string | undefined> => {
		let models: any[];
		try {
			models = await ctx.modelRegistry.getAvailable();
		} catch {
			return undefined;
		}
		if (!models?.length) return undefined;
		const ui = tui ?? (await loadTui());
		try {
			return await ctx.ui.custom<string | undefined>(async (tuiInstance, theme, keybindings, done) => {
				if (!ui) {
					done(undefined);
					return {render: () => [], invalidate() {}};
				}
				return modelPickerComponent(ui, models, config.model, tuiInstance, theme, keybindings, done);
			});
		} catch {
			return undefined;
		}
	};

	/** The /superego command, returned as text. Exposed so tests can drive it without a UI. */
	async function command(args: string, ctx: any): Promise<string> {
		const trimmed = args.trim();
		const sub = trimmed.split(/\s+/)[0] ?? "";
		const arg = trimmed.slice(sub.length).trim();
		switch (sub) {
			case "":
				return summary();
			case "off":
			case "watch":
			case "plan":
			case "steer":
				pausedFrom = undefined;
				return setMode(ctx, sub, "command");
			case "model": {
				if (!arg) {
					if (ctx?.mode !== "tui" || !ctx.ui?.custom) return modelStatusText();
					const selected = await pickOverseer(ctx);
					return selected ? setOverseer(selected, ctx) : modelStatusText();
				}
				return setOverseer(arg, ctx);
			}
			case "goal": {
				if (!arg) return `superego goal:\n${goalText(state) || "(none captured yet)"}`;
				setGoal(state, arg);
				pi.appendEntry(CUSTOM_TYPE, {kind: "goal", text: arg} satisfies EntryData);
				return "superego: goal replaced";
			}
			case "tell": {
				if (!arg) return "superego: usage: /superego tell <message for the overseer>";
				addHumanNote(state, arg);
				pi.appendEntry(CUSTOM_TYPE, {kind: "tell", text: arg} satisfies EntryData);
				if (mode === "off") return "superego: message recorded; superego is off, so the overseer reads it once you turn it on";
				manualPending = true;
				return "superego: message sent; the overseer reads it at the next turn boundary";
			}
			case "chat": {
				if (!arg) {
					if (!hasUI(ctx)) return "superego: usage: /superego chat <message for the overseer>";
					panel.ctx = ctx;
					const h = panel.handle;
					if (!h) openPanel(ctx, true, true);
					else {
						panel.comp?.openChat();
						if (h.isHidden()) h.setHidden(false);
						h.focus();
					}
					refreshPanel();
					return `superego: chat open in the panel; ⏎ sends, Esc goes back to the timeline, ${PANEL_SHORTCUT} to the editor`;
				}
				const r = await chat(arg, ctx);
				return r.error && !r.answer ? `superego: no answer (${r.error})` : `superego: ${r.answer}`;
			}
			case "compact":
			case "reset": {
				const keep = sub === "reset" ? 0 : arg ? Number.parseInt(arg, 10) : COMPACT_KEEP;
				if (!Number.isInteger(keep) || keep < 0) return `superego: usage: /superego compact [reviews to keep, default ${COMPACT_KEEP}] | /superego reset`;
				const before = {messages: state.conversation.length, chars: conversationChars(state.conversation)};
				if (!before.messages) return "superego: the overseer conversation is empty; nothing to compact";
				compactConversation(state, keep);
				pi.appendEntry(CUSTOM_TYPE, {kind: "compact", keep} satisfies EntryData);
				const after = {messages: state.conversation.length, chars: conversationChars(state.conversation)};
				audit({kind: "compact", keep, turn: state.turn, fromMessages: before.messages, toMessages: after.messages, fromChars: before.chars, toChars: after.chars});
				const k = (n: number) => `${Math.round(n / 1000)}k chars`;
				return `superego: overseer context ${keep ? `compacted, kept the last ${keep} review${keep === 1 ? "" : "s"}` : "reset to goal and checklist"}: ${before.messages} → ${after.messages} messages, ${k(before.chars)} → ${k(after.chars)}`;
			}
			case "review":
				if (mode === "off") return "superego is off; turn it on with /superego watch";
				manualPending = true;
				return "superego: review at the next turn boundary";
			case "panel":
				return togglePanel(ctx);
			case "pause":
				return pause(ctx);
			case "resume":
				return resume(ctx);
			case "why":
				return whyText(Math.max(1, Math.min(50, Number.parseInt(arg || "5", 10) || 5)));
			default:
				return `superego: unknown subcommand "${sub}". Use: ${SUBCOMMANDS.join(" | ")}`;
		}
	}

	pi.registerCommand("superego", {
		description: "superego overseer: status, off|watch|plan|steer, model [p/id] (searchable picklist without argument), goal [text], tell <msg>, chat [msg], compact [n], reset, review, why [n], panel, pause, resume",
		getArgumentCompletions: (prefix: string) => {
			const items = SUBCOMMANDS.filter((c) => c.startsWith(prefix.trim())).map((c) => ({value: c, label: c}));
			return items.length ? items : null;
		},
		handler: async (args: string, ctx: any) => {
			const out = await command(args ?? "", ctx);
			const warn = /not found|no overseer|unknown subcommand|must be/.test(out);
			if (hasUI(ctx)) notify(ctx, out, warn ? "warning" : "info");
			else console.log(out);
		},
	});

	pi.registerShortcut?.(PANEL_SHORTCUT, {
		description: "superego: show and focus the panel, or give focus back to the editor",
		handler: (ctx: any) => panelShortcut(ctx),
	});

	pi.on("session_shutdown", () => abortChat());

	pi.on("session_start", async (event: any, ctx: any) => {
		const loaded = loadConfig();
		config = loaded.config;
		cwd = ctx.cwd ?? process.cwd();
		session = ctx.sessionManager?.getSessionId?.() ?? "";
		workerModel = modelName(ctx.model);
		manualPending = false;
		spendNotified = false;
		baseCommit = undefined;
		briefTried = false;
		pausedFrom = undefined;
		// A chat still running belongs to the previous session.
		abortChat();

		mode = resolveMode(pi.getFlag(FLAG), process.env[ENV], config);
		if (mode !== "off" && !splitModel(config.model)) {
			notify(ctx, `superego: no overseer model configured; set "model": "provider/model-id" in ~/.pi/agent/superego.json. Staying off.`, "warning");
			mode = "off";
		}
		if (loaded.warnings.length) {
			notify(ctx, `superego: ignored invalid config keys: ${loaded.warnings.join(", ")}`, "warning");
		}
		if (mode !== "off" && config.model === workerModel) {
			notify(ctx, "superego: the overseer is the same model as the worker.", "warning");
		}

		rebuild(ctx);
		if (mode !== "off") baseCommit = gitHead(cwd);
		// A resumed session already had its chance at a brief.
		if (state.turn > 0 || state.brief) briefTried = true;
		if (mode !== "off") {
			audit({
				kind: "start",
				reason: event.reason ?? "",
				warnings: loaded.warnings,
				convHash: conversationHash(state.conversation),
				exchanges: exchangeCount(state.conversation),
				pendingTurns: state.pending.length,
			});
		}
		setStatus(ctx);
	});

	pi.on("session_tree", async (_event: any, ctx: any) => {
		rebuild(ctx);
		setStatus(ctx);
	});

	pi.on("model_select", async (_event: any, ctx: any) => {
		workerModel = modelName(ctx.model);
	});

	/** Ask the overseer for the brief; returns the message for the worker, or undefined. */
	const makeBrief = (prompt: string, ctx: any): Promise<string | undefined> => exclusive(() => makeBriefNow(prompt, ctx));

	async function makeBriefNow(prompt: string, ctx: any): Promise<string | undefined> {
		setStatus(ctx, true);
		const files = readReferenced(cwd, referencedPaths(prompt), config.redactPaths);
		const repo = repoFiles(cwd, config.redactPaths);
		const picked = rankFiles(repo.files, [prompt, ...files.map((f) => f.text)].join("\n"));
		const tools = readTools(["list_files", "grep", "read_file"]);
		const request = briefRequest(files, picked, repo.total, !!tools);
		const promptText = prompt.trim();
		let history = state.conversation;
		if (!state.goalBase) {
			history = [{role: "user", text: goalMessage(promptText)}, ...state.conversation];
		} else {
			const later = promptMessage(promptText, state.turn + 1);
			const recorded = state.goalLater.includes(promptText) || state.conversation.some((m) => m.text === goalMessage(promptText) || m.text === later);
			if (!recorded) history = [...state.conversation, {role: "user", text: later}];
		}
		const r = await judge(ctx.modelRegistry, config.model, SYSTEM_PROMPT, [...history, {role: "user", text: request}], {
			timeoutMs: config.timeoutMs,
			maxTokens: config.maxTokens,
			signal: ctx.signal,
			tools,
		});
		const parsed = parseBrief(r.error ? "" : r.text);
		const error = r.error ?? parsed.error;
		const sent = !error && parsed.ok && !!parsed.brief;
		const data: EntryData = {
			kind: "brief",
			brief: parsed.brief,
			notes: parsed.notes || undefined,
			sent,
			costUsd: r.costUsd,
			ms: r.ms,
			error,
			files: files.map((f) => f.path),
			request,
			reply: r.error || !r.text ? undefined : r.text,
			toolCalls: r.toolCalls?.length ? r.toolCalls.map((c) => toolCallLabel(c.name, c.args)) : undefined,
		};
		applyEntry(state, data);
		pi.appendEntry(CUSTOM_TYPE, data);
		audit({kind: "brief", sent, error, files: data.files, repoFiles: repo.total, briefChars: parsed.brief.length, toolCalls: r.toolCalls?.map((c) => ({call: toolCallLabel(c.name, c.args), chars: c.chars, isError: c.isError || undefined})), rounds: r.rounds, ms: r.ms, usage: r.usage, costUsd: r.costUsd, brief: parsed.brief} as AuditEvent);
		if (error) notify(ctx, `superego: no brief (${error}); the worker starts without one.`, "warning");
		setStatus(ctx);
		return sent ? briefMessage(parsed.brief) : undefined;
	}

	// When superego can talk to the worker, the worker is told where [superego] messages come from
	// (M0: it otherwise wonders whether they are a prompt injection). Before the first turn, plan
	// mode (and steer mode with `brief`) sends the overseer's brief as the worker's first message.
	pi.on("before_agent_start", async (event: any, ctx: any) => {
		if (mode !== "steer" && mode !== "plan") return;
		const out: {systemPrompt?: string; message?: any} = {};
		if (typeof event?.systemPrompt === "string") out.systemPrompt = `${event.systemPrompt}\n\n${WORKER_NOTE}`;
		const wantsBrief = mode === "plan" || config.brief;
		const prompt = typeof event?.prompt === "string" ? event.prompt : "";
		if (wantsBrief && !briefTried && state.turn === 0 && prompt.trim() && !spendCapped()) {
			briefTried = true;
			const text = await makeBrief(prompt, ctx);
			if (text) out.message = {customType: CUSTOM_TYPE, content: text, display: true, details: {trigger: "brief"} satisfies SteerDetails};
		}
		return out.systemPrompt || out.message ? out : undefined;
	});

	// Human prompts are tracked even while off, so turning superego on mid-session has them.
	// message_end carries the user message exactly as stored on the branch, so the live
	// conversation matches the rebuilt one (before_agent_start's prompt lacks image hints).
	pi.on("message_end", async (event: any) => {
		const m = event?.message;
		if (m?.role === "user") addPrompt(state, promptText(m.content));
	});

	pi.on("turn_end", async (event: any, ctx: any) => {
		// Turns are digested even while off, so turning superego on gives the first review the whole session.
		const digest = recordTurn(state, event.message ?? {}, event.toolResults ?? [], digestOptions());
		if (mode === "off") return;
		if (config.auditDigests) {
			audit({
				kind: "turn",
				turn: state.turn,
				digestChars: digest.length,
				pendingTurns: state.pending.length,
				pendingChars: state.pending.reduce((n, p) => n + p.digest.length, 0),
				digest,
			});
		}

		const percent = ctx.getContextUsage?.()?.percent;
		if (typeof percent === "number" && percent <= config.triggers.contextPressure) state.pressureReviewed = false;

		// plan mode reviews only at the end (and on /superego review).
		if (mode === "plan" && !manualPending) return;
		const decision = evaluateTriggers(
			{
				turn: state.turn,
				features: state.features,
				lastReviewTurn: state.lastReviewTurn,
				lastWriteTurn: state.lastWriteTurn,
				lastSteerTurn: state.lastSteer?.turn,
				contextPercent: typeof percent === "number" ? percent : undefined,
				pressureReviewed: state.pressureReviewed,
				manual: manualPending,
			},
			{...config.triggers, ...TRIGGER_EXTRAS},
		);
		if (!decision.review || !decision.trigger) return;

		if (spendCapped()) {
			if (!spendNotified) {
				spendNotified = true;
				notify(ctx, `superego: spend cap $${config.maxSpendUsd} reached; no more reviews this session.`, "warning");
			}
			setStatus(ctx);
			return;
		}

		manualPending = false;
		const r = await review(decision.trigger, decision.fired, ctx);
		const entries = [...(event.entries ?? []), {type: "custom", customType: CUSTOM_TYPE, data: r.data}];
		if (!r.inject) return {entries};
		// continue: a steer on the worker's final turn must still reach it.
		return {entries: [...entries, steerEntry(r)], continue: true};
	});

	// Completion check (PLAN.md §5.6): when the worker stops on its own, ask the overseer whether the
	// goal is met. In steer mode an unmet goal is nudged with one continuation, up to maxNudges.
	// Aborted or errored runs are left alone; watch mode records the verdict only.
	let lastCompletionTurn = -1;
	pi.on("agent_before_settle", async (event: any, ctx: any) => {
		if (mode === "off" || !config.completionCheck || event?.outcome !== "completed") return;
		if (state.turn === 0 || state.turn === lastCompletionTurn) return;
		if (spendCapped()) return;
		lastCompletionTurn = state.turn;
		const r = await review("completion", ["completion"], ctx, true);
		const entries = [...(event.entries ?? []), {type: "custom", customType: CUSTOM_TYPE, data: r.data}];
		if (!r.inject) return {entries};
		return {entries: [...entries, steerEntry(r)], continue: true};
	});

	// Exposed for tests and later milestones.
	return {
		get mode() {
			return mode;
		},
		get state() {
			return state;
		},
		get config() {
			return config;
		},
		requestReview() {
			manualPending = true;
		},
		command,
	};
}
