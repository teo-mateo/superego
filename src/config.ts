// Load and save ~/.pi/agent/superego.json. Pure apart from the two fs helpers at the bottom.

import {randomUUID} from "node:crypto";
import fs from "node:fs";
import {homedir} from "node:os";
import {basename, dirname, join} from "node:path";

export type Mode = "off" | "watch" | "plan" | "steer";
export const MODES: readonly Mode[] = ["off", "watch", "plan", "steer"];

export type ShowVerdicts = "off" | "steers" | "all";
const SHOW_VERDICTS: readonly ShowVerdicts[] = ["off", "steers", "all"];

export interface TriggerConfig {
	cadence: number;
	repeatCall: number;
	errorStreak: number;
	sameError: number;
	noProgress: number;
	contextPressure: number;
	postSteer: number;
	cooldown: number;
}

export interface Config {
	/** Overseer as "provider/model-id"; the model id may itself contain slashes. */
	model: string;
	defaultMode: Mode;
	timeoutMs: number;
	maxTokens: number;
	minConfidence: number;
	maxSteers: number;
	maxNudges: number;
	allowAbort: boolean;
	completionCheck: boolean;
	/** Steer mode also sends the worker a brief before turn 1 (plan mode always does). */
	brief: boolean;
	/** The completion check sees `git diff` against the commit the session started on, up to this many chars (0: off). */
	completionDiffChars: number;
	/** The brief and the completion check may call read-only workspace tools (read_file, grep, list_files, diff). */
	readTools: boolean;
	/** Model calls per brief or completion check that may end in tool calls. */
	toolRounds: number;
	sendToolResults: boolean;
	redactPaths: string[];
	maxSpendUsd: number;
	showVerdicts: ShowVerdicts;
	auditDigests: boolean;
	auditPath: string;
	triggers: TriggerConfig;
}

export const DEFAULT_CONFIG_PATH = join(homedir(), ".pi/agent/superego.json");
export const DEFAULT_AUDIT_PATH = join(homedir(), ".pi/agent/superego/audit.jsonl");

export const DEFAULTS: Config = {
	model: "",
	defaultMode: "off",
	timeoutMs: 120_000,
	maxTokens: 8192,
	minConfidence: 0.7,
	maxSteers: 25,
	maxNudges: 2,
	allowAbort: false,
	completionCheck: true,
	brief: true,
	completionDiffChars: 40_000,
	readTools: true,
	toolRounds: 8,
	sendToolResults: true,
	redactPaths: ["**/.env*", "**/*.pem", "~/.pgpass"],
	maxSpendUsd: 2.0,
	showVerdicts: "steers",
	auditDigests: false,
	auditPath: DEFAULT_AUDIT_PATH,
	triggers: {
		cadence: 6,
		repeatCall: 3,
		errorStreak: 3,
		sameError: 3,
		noProgress: 15,
		contextPressure: 80,
		postSteer: 3,
		cooldown: 2,
	},
};

export interface Loaded {
	config: Config;
	/** Keys that were present but invalid, and fell back to the default. */
	warnings: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function pick<T>(raw: Record<string, unknown>, key: string, fallback: T, ok: (v: unknown) => boolean, warnings: string[], prefix = ""): T {
	if (!(key in raw) || raw[key] === undefined) return fallback;
	if (ok(raw[key])) return raw[key] as T;
	warnings.push(`${prefix}${key}`);
	return fallback;
}

const posInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
const nonNegNum = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const unit = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;
const bool = (v: unknown) => typeof v === "boolean";
const str = (v: unknown) => typeof v === "string";
const oneOf = (xs: readonly string[]) => (v: unknown) => typeof v === "string" && xs.includes(v);

/** Merge a parsed config object over the defaults, keeping defaults for invalid values. */
export function parseConfig(raw: unknown): Loaded {
	const warnings: string[] = [];
	if (raw === undefined || raw === null) return {config: structuredClone(DEFAULTS), warnings};
	if (!isObj(raw)) return {config: structuredClone(DEFAULTS), warnings: ["<root>"]};
	const d = DEFAULTS;
	const p = <T>(k: keyof Config, ok: (v: unknown) => boolean) => pick<T>(raw, k, d[k] as T, ok, warnings);

	const t = isObj(raw.triggers) ? raw.triggers : {};
	if ("triggers" in raw && !isObj(raw.triggers)) warnings.push("triggers");
	const tp = (k: keyof TriggerConfig, ok: (v: unknown) => boolean) => pick<number>(t, k, d.triggers[k], ok, warnings, "triggers.");

	const config: Config = {
		model: p("model", str),
		defaultMode: p("defaultMode", oneOf(MODES)),
		timeoutMs: p("timeoutMs", posInt),
		maxTokens: p("maxTokens", posInt),
		minConfidence: p("minConfidence", unit),
		maxSteers: p("maxSteers", (v) => Number.isInteger(v) && (v as number) >= 0),
		maxNudges: p("maxNudges", (v) => Number.isInteger(v) && (v as number) >= 0),
		allowAbort: p("allowAbort", bool),
		completionCheck: p("completionCheck", bool),
		brief: p("brief", bool),
		completionDiffChars: p("completionDiffChars", (v) => Number.isInteger(v) && (v as number) >= 0),
		readTools: p("readTools", bool),
		toolRounds: p("toolRounds", posInt),
		sendToolResults: p("sendToolResults", bool),
		redactPaths: [...p<string[]>("redactPaths", (v) => Array.isArray(v) && v.every(str))],
		maxSpendUsd: p("maxSpendUsd", nonNegNum),
		showVerdicts: p("showVerdicts", oneOf(SHOW_VERDICTS)),
		auditDigests: p("auditDigests", bool),
		auditPath: expandHome(p("auditPath", (v) => str(v) && (v as string).length > 0)),
		triggers: {
			cadence: tp("cadence", posInt),
			repeatCall: tp("repeatCall", posInt),
			errorStreak: tp("errorStreak", posInt),
			sameError: tp("sameError", posInt),
			noProgress: tp("noProgress", posInt),
			contextPressure: tp("contextPressure", (v) => typeof v === "number" && v > 0 && v <= 100),
			postSteer: tp("postSteer", posInt),
			cooldown: tp("cooldown", (v) => Number.isInteger(v) && (v as number) >= 0),
		},
	};
	return {config, warnings};
}

export function expandHome(p: string): string {
	return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Split "provider/model-id" at the first slash. */
export function splitModel(spec: string): {provider: string; id: string} | undefined {
	const i = spec.indexOf("/");
	if (i <= 0 || i === spec.length - 1) return undefined;
	return {provider: spec.slice(0, i), id: spec.slice(i + 1)};
}

/** Flag beats env beats config. Unknown values are ignored at that level. */
export function resolveMode(flag: unknown, env: string | undefined, config: Config): Mode {
	for (const v of [flag, env]) {
		if (typeof v === "string" && (MODES as readonly string[]).includes(v.trim().toLowerCase())) {
			return v.trim().toLowerCase() as Mode;
		}
	}
	return config.defaultMode;
}

export function configPath(): string {
	return process.env.SUPEREGO_CONFIG ? expandHome(process.env.SUPEREGO_CONFIG) : DEFAULT_CONFIG_PATH;
}

export function loadConfig(path = configPath()): Loaded {
	let text: string;
	try {
		text = fs.readFileSync(path, "utf8");
	} catch {
		return parseConfig(undefined);
	}
	try {
		return parseConfig(JSON.parse(text));
	} catch {
		return {config: structuredClone(DEFAULTS), warnings: ["<unparseable json>"]};
	}
}

export interface SaveConfigResult {
	ok: boolean;
	error?: string;
}

/** Write a partial update, preserving unknown and unchanged keys already in the file. */
export function saveConfig(patch: Partial<Config>, path = configPath()): SaveConfigResult {
	let target = path;
	let mode: number | undefined;
	try {
		target = fs.realpathSync(path);
		mode = fs.statSync(target).mode & 0o7777;
	} catch (e) {
		if ((e as any)?.code !== "ENOENT") return {ok: false, error: "config file could not be read"};
	}
	let text: string | undefined;
	try {
		text = fs.readFileSync(target, "utf8");
	} catch (e) {
		if ((e as any)?.code !== "ENOENT") return {ok: false, error: "config file could not be read"};
	}
	let current: Record<string, unknown> = {};
	if (text !== undefined) {
		try {
			const parsed = JSON.parse(text);
			if (!isObj(parsed)) return {ok: false, error: "config file is not a JSON object"};
			current = parsed;
		} catch {
			return {ok: false, error: "config file is not valid JSON"};
		}
	}
	let temp: string | undefined;
	try {
		fs.mkdirSync(dirname(target), {recursive: true});
		temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
		fs.writeFileSync(temp, `${JSON.stringify({...current, ...patch}, null, 2)}\n`, {flag: "wx"});
		if (mode !== undefined) fs.chmodSync(temp, mode);
		fs.renameSync(temp, target);
		return {ok: true};
	} catch {
		if (temp) {
			try {
				fs.unlinkSync(temp);
			} catch {}
		}
		return {ok: false, error: "config file could not be written"};
	}
}
