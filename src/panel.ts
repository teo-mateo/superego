// The live superego panel (issue 29): an overlay docked on the right that shows the overseer's
// checklist, the brief and a timeline of briefs and reviews. Reads State only; never calls the
// overseer. Rendering helpers (width, wrapping, keys) are injected so tests run without pi-tui.

import type {Config, Mode} from "./config.ts";
import {chatAnswer} from "./prompt.ts";
import type {ChatEvent, State, TimelineEvent} from "./state.ts";

export interface PanelKit {
	visibleWidth(s: string): number;
	truncateToWidth(s: string, width: number, ellipsis?: string, pad?: boolean): string;
	wrapTextWithAnsi(s: string, width: number): string[];
	matchesKey(data: string, key: string): boolean;
	/** A one-line text field (pi-tui Input inside pi). */
	input(): TextInput;
}

/** The slice of pi-tui's Input the chat uses. `focused` makes it draw the cursor. */
export interface TextInput {
	focused: boolean;
	handleInput(data: string): void;
	render(width: number): string[];
	getValue(): string;
	setValue(value: string): void;
}

/** A chat message on its way to the overseer. */
export interface ChatPending {
	text: string;
	since: number;
}

export interface PanelTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export interface PanelSource {
	state(): State;
	mode(): Mode;
	config(): Config;
	/** Epoch ms when the running overseer call started, if one is running. */
	busySince(): number | undefined;
	/** Steering is paused (/superego pause): the mode to go back to. */
	pausedFrom(): Mode | undefined;
	/** Terminal rows, to size the panel. */
	rows(): number;
	now(): number;
	/** The chat message being answered, if any. */
	chatPending(): ChatPending | undefined;
}

export interface PanelActions {
	review(): void;
	cycleMode(): void;
	editGoal(): void;
	togglePause(): void;
	hide(): void;
	/** Give focus back to the editor and keep the panel shown. */
	unfocus(): void;
	/** Send the human's chat message to the overseer. */
	chat(text: string): void;
}

/** Focuses the panel from the editor (a pi shortcut) and, handled here, gives focus back. */
export const PANEL_SHORTCUT = "alt+s";

export type ItemStatus = "done" | "pending" | "unverified";
export interface ChecklistItem {
	status: ItemStatus;
	/** "T18" from "[done T18]". */
	turn?: string;
	text: string;
}

const MARKER = /\[(done|pending|unverified)(?:\s+(T\d+))?\]/gi;

/** The overseer's notes as a checklist: text before the first marker is the heading. */
export function parseChecklist(notes: string): {heading: string; items: ChecklistItem[]} {
	const marks = [...notes.matchAll(MARKER)];
	if (!marks.length) return {heading: notes.trim(), items: []};
	const clean = (t: string) =>
		t
			.replace(/\s*\d+[.)]\s*$/, "")
			.replace(/^[\s;,.:-]+|[\s;,]+$/g, "")
			.trim();
	const items = marks.map((m, i) => ({
		status: m[1].toLowerCase() as ItemStatus,
		turn: m[2]?.toUpperCase(),
		text: clean(notes.slice(m.index! + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined)),
	}));
	return {heading: clean(notes.slice(0, marks[0].index)), items: items.filter((x) => x.text)};
}

const ICON: Record<ItemStatus, string> = {done: "✅", pending: "⏳", unverified: "❓"};
const NEXT_MODE: Partial<Record<Mode, Mode>> = {watch: "plan", plan: "steer", steer: "watch", off: "watch"};
export const nextMode = (m: Mode): Mode => NEXT_MODE[m] ?? "watch";

/** Lines PgUp/PgDn scroll the chat. */
const CHAT_PAGE = 10;
/** Continuation indent of chat lines; the first line carries the speaker ("you ", "sg  "). */
const CHAT_INDENT = "    ";

const money = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`;
const secs = (ms: number) => `${Math.max(0, Math.round(ms / 1000))}s`;

/** One timeline line, without colour: what the overseer did and with what result. */
export function eventLine(e: TimelineEvent): {text: string; tone: "error" | "warning" | "success" | "muted" | "text"} {
	const reads = e.toolCalls?.length ? ` · ${e.toolCalls.length} reads` : "";
	if (e.kind === "brief") {
		if (e.error) return {text: `T0 brief failed: ${e.error}`, tone: "error"};
		return {text: `T0 brief ${e.sent ? "sent" : "not sent"}${reads}`, tone: e.sent ? "success" : "warning"};
	}
	if (e.error) return {text: `T${e.turn} ${e.trigger} → error: ${e.error}`, tone: "error"};
	const what = e.action === "continue" ? "continue" : `${e.nudge ? "nudge" : e.action}${e.problem ? ` ${e.problem}` : ""}`;
	const conf = typeof e.confidence === "number" ? ` ${e.confidence.toFixed(2)}` : "";
	const fate = e.action === "continue" ? "" : e.steered ? " ✉" : e.taken ? ` (${e.taken})` : e.wouldSteer ? " (would steer)" : " (recorded)";
	const msg = e.steered && e.message ? `: ${e.message}` : "";
	return {text: `T${e.turn} ${e.trigger} → ${what}${conf}${fate}${reads}${msg}`, tone: e.steered ? "warning" : e.action === "continue" ? "muted" : "text"};
}

/** The expanded view of one event: every field worth reading. */
export function eventDetail(e: TimelineEvent): string[] {
	const out: string[] = [];
	const add = (k: string, v: unknown) => {
		if (v !== undefined && v !== "" && v !== null) out.push(`${k}: ${v}`);
	};
	if (e.kind === "brief") {
		add("files", e.files?.join(", "));
		add("error", e.error);
	} else {
		add("trigger", e.trigger);
		add("mode", e.mode);
		add("action", e.action);
		add("problem", e.problem);
		add("confidence", e.confidence);
		add("taken", e.taken);
		add("reason", e.reason);
		add("message", e.message);
		add("error", e.error);
	}
	const cost = [typeof e.costUsd === "number" ? money(e.costUsd) : "", typeof e.ms === "number" ? `${(e.ms / 1000).toFixed(1)}s` : ""].filter(Boolean).join(" · ");
	add("cost", cost);
	for (const c of e.toolCalls ?? []) out.push(`  read ${c}`);
	return out;
}

export class SuperegoPanel {
	/** Set by the TUI when focus changes (Focusable). */
	focused = false;
	private selected = -1;
	private expanded = false;
	private briefOpen = false;
	/** The chat replaces the timeline while it is open. */
	private chatOpen = false;
	/** Chat lines scrolled up from the newest. */
	private chatScroll = 0;
	private chatInput?: TextInput;

	constructor(
		private readonly src: PanelSource,
		private readonly theme: PanelTheme,
		private readonly kit: PanelKit,
		private readonly actions: PanelActions,
	) {}

	invalidate(): void {}

	/** Open the chat (and its text field); the next keys type into it. */
	openChat(): void {
		this.chatOpen = true;
		this.chatScroll = 0;
	}

	get chatIsOpen(): boolean {
		return this.chatOpen;
	}

	private input(): TextInput {
		this.chatInput ??= this.kit.input();
		return this.chatInput;
	}

	private chatKeys(data: string): void {
		const k = (key: string) => this.kit.matchesKey(data, key);
		if (k("escape")) {
			this.chatOpen = false;
			return;
		}
		if (k("return")) {
			const text = this.input().getValue().trim();
			if (!text || this.src.chatPending()) return;
			this.input().setValue("");
			this.chatScroll = 0;
			this.actions.chat(text);
			return;
		}
		if (k("up")) this.chatScroll += 1;
		else if (k("down")) this.chatScroll = Math.max(0, this.chatScroll - 1);
		else if (k("pageUp")) this.chatScroll += CHAT_PAGE;
		else if (k("pageDown")) this.chatScroll = Math.max(0, this.chatScroll - CHAT_PAGE);
		else this.input().handleInput(data);
	}

	handleInput(data: string): void {
		const k = (key: string) => this.kit.matchesKey(data, key);
		const n = this.src.state().timeline.length;
		// pi only matches extension shortcuts while its editor has focus, so the panel handles its own.
		if (k(PANEL_SHORTCUT)) return this.actions.unfocus();
		if (this.chatOpen) return this.chatKeys(data);
		if (k("escape")) return this.actions.hide();
		if (k("up")) {
			this.selected = this.selected < 0 ? n - 1 : Math.max(0, this.selected - 1);
		} else if (k("down")) {
			this.selected = this.selected < 0 || this.selected >= n - 1 ? -1 : this.selected + 1;
		} else if (k("return")) {
			if (this.selected < 0 && n) this.selected = n - 1;
			this.expanded = !this.expanded;
		} else if (data === "b") {
			this.briefOpen = !this.briefOpen;
		} else if (data === "r") {
			this.actions.review();
		} else if (data === "m") {
			this.actions.cycleMode();
		} else if (data === "g") {
			this.actions.editGoal();
		} else if (data === "p") {
			this.actions.togglePause();
		} else if (data === "c") {
			this.openChat();
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const inner = Math.max(10, width - 4);
		const st = this.src.state();
		const cfg = this.src.config();
		const mode = this.src.mode();
		const rows = Math.max(12, this.src.rows() - 2);
		const fit = (s: string) => this.kit.truncateToWidth(s, inner, "…");
		const wrap = (s: string, indent = "") => this.kit.wrapTextWithAnsi(s, inner - this.kit.visibleWidth(indent)).map((l) => indent + l);
		const title = (s: string) => th.fg("accent", th.bold(s));

		// Header
		const head: string[] = [];
		const paused = this.src.pausedFrom();
		const modeText = paused ? `${mode} (paused ${paused})` : mode;
		head.push(fit(`${title("superego")} ${th.fg("muted", "·")} ${modeText} ${th.fg("muted", "·")} ${th.fg("dim", cfg.model || "no model")}`));
		const busy = this.src.busySince();
		const status = busy !== undefined ? th.fg("warning", `reviewing… ${secs(this.src.now() - busy)}`) : th.fg("dim", "idle");
		head.push(fit(`${status} ${th.fg("muted", "·")} turn ${st.turn}`));
		const spend = cfg.maxSpendUsd > 0 ? `${money(st.spendUsd)}/${money(cfg.maxSpendUsd)}` : money(st.spendUsd);
		head.push(fit(th.fg("dim", `${st.reviews} reviews · steers ${st.steers}/${cfg.maxSteers} · nudges ${st.nudges}/${cfg.maxNudges} · ${spend}`)));

		// Checklist
		const cl = parseChecklist(st.notes);
		const check: string[] = [];
		const done = cl.items.filter((i) => i.status === "done").length;
		check.push(title("Checklist") + (cl.items.length ? th.fg("dim", `  ${done}/${cl.items.length} done`) : ""));
		if (!st.notes.trim()) check.push(th.fg("dim", "no notes yet"));
		if (cl.heading) check.push(...wrap(th.fg("dim", cl.heading)));
		for (const it of cl.items) {
			const turn = it.turn ? th.fg("dim", ` ${it.turn}`) : "";
			const color = it.status === "done" ? "text" : it.status === "pending" ? "warning" : "muted";
			const lines = wrap(th.fg(color, it.text) + turn, "   ");
			lines[0] = `${ICON[it.status]} ${lines[0].slice(3)}`;
			check.push(...lines);
		}

		// Brief
		const brief: string[] = [];
		if (st.briefText) {
			brief.push(`${title("Brief")} ${th.fg("dim", this.briefOpen ? "(b to fold)" : "(b to open)")}`);
			if (this.briefOpen) for (const l of st.briefText.split("\n")) brief.push(...wrap(l));
			else brief.push(fit(th.fg("dim", st.briefText.split("\n").find((l) => l.trim()) ?? "")));
		}

		// Footer
		const keys = !this.focused
			? `alt+s: focus the panel${this.chatOpen ? " to chat" : ""} · /superego panel: hide`
			: this.chatOpen
				? "⏎ send · ↑↓ PgUp PgDn scroll · esc timeline · alt+s editor"
				: "↑↓ select · ⏎ expand · c chat · b brief · r review · m mode · g goal · p pause · alt+s editor · esc hide";
		const foot = wrap(th.fg("dim", keys));

		// Timeline gets what is left; checklist and an open brief give way first.
		const fixed = head.length + foot.length + 4; // separators
		const minTimeline = 4;
		let checkRows = check.length;
		let briefRows = brief.length;
		const over = () => fixed + checkRows + briefRows + minTimeline - rows;
		if (over() > 0) briefRows = Math.max(Math.min(brief.length, 2), briefRows - over());
		if (over() > 0) checkRows = Math.max(Math.min(check.length, 3), checkRows - over());
		const clip = (xs: string[], n: number) => (xs.length > n ? [...xs.slice(0, Math.max(0, n - 1)), th.fg("dim", `… ${xs.length - n + 1} more`)] : xs);
		const timelineRows = Math.max(minTimeline, rows - fixed - checkRows - briefRows);
		const timeline = this.chatOpen ? this.chat(st.chats, timelineRows, inner, wrap) : this.timeline(st.timeline, timelineRows, inner, fit, wrap);

		const sep = th.fg("borderMuted", "─".repeat(inner));
		const body = [...head, sep, ...clip(check, checkRows), ...(brief.length ? [sep, ...clip(brief, briefRows)] : []), sep, ...timeline, sep, ...foot];
		return this.box(body, width);
	}

	private timeline(events: readonly TimelineEvent[], rows: number, inner: number, fit: (s: string) => string, wrap: (s: string, indent?: string) => string[]): string[] {
		const th = this.theme;
		const out = [th.fg("accent", th.bold("Timeline")) + th.fg("dim", events.length ? `  ${events.length}` : "")];
		if (!events.length) return [...out, th.fg("dim", "nothing yet")];
		const sel = this.selected >= 0 && this.selected < events.length ? this.selected : events.length - 1;
		const detail = this.expanded ? eventDetail(events[sel]).flatMap((l) => wrap(th.fg("text", l), "   ")) : [];
		const room = Math.max(1, rows - 1 - detail.length);
		// Keep the selected line in view, newest at the bottom.
		const end = Math.min(events.length, Math.max(sel + 1, Math.min(events.length, sel + Math.ceil(room / 2))));
		const start = Math.max(0, end - room);
		for (let i = start; i < end; i++) {
			const {text, tone} = eventLine(events[i]);
			const mark = i === sel && (this.focused || this.selected >= 0) ? th.fg("accent", "▶ ") : "  ";
			out.push(mark + fit(th.fg(tone, text)));
			if (i === sel && detail.length) out.push(...detail);
		}
		return out.map((l) => this.kit.truncateToWidth(l, inner, "…"));
	}

	/** The chat: your messages and the overseer's answers, newest at the bottom, then the text field. */
	private chat(chats: readonly ChatEvent[], rows: number, inner: number, wrap: (s: string, indent?: string) => string[]): string[] {
		const th = this.theme;
		const pending = this.src.chatPending();
		const busy = this.src.busySince();
		const lines: string[] = [];
		const said = (who: string, color: string, text: string) => {
			const paras = text.split("\n");
			paras.forEach((para, i) => {
				for (const [j, l] of wrap(th.fg(color, para || " "), CHAT_INDENT).entries()) lines.push(i === 0 && j === 0 ? `${th.fg("accent", who)}${l.slice(CHAT_INDENT.length)}` : l);
			});
		};
		for (const c of chats) {
			said("you ", "text", c.text);
			const answer = c.reply ? chatAnswer(c.reply).answer : "";
			if (answer) said("sg  ", "muted", answer);
			if (c.error && !answer) lines.push(...wrap(th.fg("error", `no answer: ${c.error}`), CHAT_INDENT));
			if (c.deliver) lines.push(...wrap(th.fg("dim", "↪ passes it on to the worker at the next review"), CHAT_INDENT));
			lines.push("");
		}
		if (pending) {
			said("you ", "text", pending.text);
			// Reviews and chats take turns; a running review finishes first.
			const wait = busy !== undefined ? "waiting for the running review…" : `thinking… ${secs(this.src.now() - pending.since)}`;
			lines.push(CHAT_INDENT + th.fg("warning", wait));
		}
		if (!chats.length && !pending) lines.push(...wrap(th.fg("dim", "Ask the overseer anything, or tell it how to review. The worker never sees the chat."), ""));

		const head = th.fg("accent", th.bold("Chat")) + th.fg("dim", chats.length ? `  ${chats.length}` : "");
		const input = this.input();
		input.focused = this.focused;
		const field = input.render(inner).map((l) => this.kit.truncateToWidth(l, inner, ""));
		const room = Math.max(1, rows - 1 - field.length);
		const maxScroll = Math.max(0, lines.length - room);
		this.chatScroll = Math.min(this.chatScroll, maxScroll);
		const end = lines.length - this.chatScroll;
		let shown = lines.slice(Math.max(0, end - room), end);
		if (end - room > 0) shown = [th.fg("dim", `↑ ${end - room + 1} more lines`), ...shown.slice(1)];
		const fit = (l: string) => this.kit.truncateToWidth(l, inner, "…");
		return [head, ...shown.map(fit), ...field];
	}

	private box(lines: string[], width: number): string[] {
		const th = this.theme;
		const inner = Math.max(10, width - 4);
		const b = (s: string) => th.fg(this.focused ? "borderAccent" : "border", s);
		const row = (s: string) => {
			const t = this.kit.truncateToWidth(s, inner, "…");
			return `${b("│")} ${t}${" ".repeat(Math.max(0, inner - this.kit.visibleWidth(t)))} ${b("│")}`;
		};
		return [b(`╭${"─".repeat(inner + 2)}╮`), ...lines.map(row), b(`╰${"─".repeat(inner + 2)}╯`)];
	}
}

/** Plain-text kit for tests and non-TUI use: ANSI-unaware widths are fine there. */
export const PLAIN_KIT: PanelKit = {
	visibleWidth: (s) => [...s.replace(/\x1b\[[0-9;]*m/g, "")].length,
	truncateToWidth: (s, w, ellipsis = "…") => {
		const chars = [...s];
		return chars.length <= w ? s : chars.slice(0, Math.max(0, w - ellipsis.length)).join("") + ellipsis;
	},
	wrapTextWithAnsi: (s, w) => {
		if (!s) return [""];
		const out: string[] = [];
		let line = "";
		for (const word of s.split(/(\s+)/)) {
			if ([...(line + word)].length > w && line.trim()) {
				out.push(line.trimEnd());
				line = word.trimStart();
			} else line += word;
			while ([...line].length > w) {
				out.push([...line].slice(0, w).join(""));
				line = [...line].slice(w).join("");
			}
		}
		if (line.trim() || !out.length) out.push(line.trimEnd());
		return out;
	},
	matchesKey: (data, key) => ({escape: "\x1b", up: "\x1b[A", down: "\x1b[B", return: "\r", "alt+s": "\x1bs", pageUp: "\x1b[5~", pageDown: "\x1b[6~", backspace: "\x7f"})[key] === data,
	input: () => plainInput(),
};

/** A minimal text field for tests and non-TUI use: printable keys, backspace; the cursor is a block. */
export function plainInput(): TextInput {
	let value = "";
	return {
		focused: false,
		handleInput(data) {
			if (data === "\x7f") value = value.slice(0, -1);
			else if ([...data].every((c) => c >= " " && c !== "\x7f")) value += data;
		},
		render(width) {
			const line = `> ${value}${this.focused ? "█" : ""}`;
			return [line.length > width ? line.slice(line.length - width) : line];
		},
		getValue: () => value,
		setValue(v) {
			value = v;
		},
	};
}
