// Parse and validate the overseer's reply (PLAN.md §5.4). Pure. Anything malformed means "continue".

export type Action = "continue" | "steer" | "abort";

export const PROBLEMS = ["looping", "stuck", "drifting", "shrinking", "early-victory", "wrong-belief", "harmful", "superego-request", "none"] as const;

export interface Verdict {
	action: Action;
	/** One of PROBLEMS, "" when the overseer did not say. */
	problem: string;
	confidence: number;
	reason: string;
	message: string;
	notes: string;
}

export interface Parsed {
	verdict: Verdict;
	/** False when the reply was unusable and the verdict is the fail-open default. */
	ok: boolean;
	error?: string;
}

export const MESSAGE_CAP = 1000;
export const NOTES_CAP = 800;
export const REASON_CAP = 300;

const ACTIONS: readonly Action[] = ["continue", "steer", "abort"];

/** Every balanced top-level {...} substring, in order, ignoring braces inside strings. */
export function jsonCandidates(text: string): string[] {
	const out: string[] = [];
	for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
		let depth = 0;
		let inStr = false;
		let esc = false;
		for (let i = start; i < text.length; i++) {
			const c = text[i];
			if (inStr) {
				if (esc) esc = false;
				else if (c === "\\") esc = true;
				else if (c === '"') inStr = false;
			} else if (c === '"') inStr = true;
			else if (c === "{") depth++;
			else if (c === "}" && --depth === 0) {
				out.push(text.slice(start, i + 1));
				break;
			}
		}
	}
	return out;
}

function lowerKeys(o: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
}

function cap(s: string, n: number): string {
	return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}

const fail = (error: string, notes = ""): Parsed => ({
	verdict: {action: "continue", problem: "", confidence: 0, reason: "", message: "", notes},
	ok: false,
	error,
});

const KEYS = "action|confidence|reason|message|notes";

/** Fix the key-quoting slips models make in otherwise good JSON (seen live: `,message":""`). */
export function repairJson(text: string): string {
	return text
		.replace(new RegExp(`([{,]\\s*)(${KEYS})"\\s*:`, "gi"), '$1"$2":')
		.replace(new RegExp(`([{,]\\s*)"(${KEYS})\\s*:`, "gi"), '$1"$2":');
}

function lastVerdictObject(text: string): Record<string, unknown> | undefined {
	let obj: Record<string, unknown> | undefined;
	for (const c of jsonCandidates(text)) {
		try {
			const v = JSON.parse(c);
			if (v && typeof v === "object" && !Array.isArray(v)) {
				const l = lowerKeys(v);
				if ("action" in l) obj = l;
			}
		} catch {}
	}
	return obj;
}

/** `previousNotes` is kept when the reply is unusable, so a bad reply does not wipe the overseer's memory. */
export function parseVerdict(text: string, previousNotes = ""): Parsed {
	if (!text.trim()) return fail("empty reply", previousNotes);

	// The last object carrying an "action" key wins: models sometimes echo the schema first.
	const obj = lastVerdictObject(text) ?? lastVerdictObject(repairJson(text));
	if (!obj) return fail("no JSON verdict found", previousNotes);

	const action = String(obj.action ?? "").trim().toLowerCase() as Action;
	if (!ACTIONS.includes(action)) return fail(`unknown action: ${String(obj.action)}`, previousNotes);

	let confidence = typeof obj.confidence === "string" ? Number.parseFloat(obj.confidence) : Number(obj.confidence);
	if (!Number.isFinite(confidence)) confidence = 0;
	if (confidence > 1 && confidence <= 100) confidence /= 100; // "85" meaning 85 %
	confidence = Math.min(1, Math.max(0, confidence));

	const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
	const message = cap(str(obj.message), MESSAGE_CAP);
	const notes = obj.notes === undefined ? previousNotes : cap(str(obj.notes), NOTES_CAP);
	const reason = cap(str(obj.reason), REASON_CAP);

	if ((action === "steer" || action === "abort") && !message) {
		return fail(`${action} without a message`, notes);
	}
	const p = str(obj.problem).toLowerCase().replace(/[\s_]+/g, "-");
	const problem = (PROBLEMS as readonly string[]).includes(p) ? p : "";
	return {verdict: {action, problem, confidence, reason, message, notes}, ok: true};
}
