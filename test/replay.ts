// Replay recorded pi sessions through superego (PLAN.md §9.3).
//
// Trigger-only (free, no pi needed):
//   bun test/replay.ts [--config superego.json] [--json] <session.jsonl | dir> ...
//
// With the overseer (runs inside pi to use its model registry and credentials; exits before
// the worker is ever called):
//   REPLAY_SESSIONS=a.jsonl,b.jsonl [REPLAY_MAX_REVIEWS=20] [REPLAY_OUT=out.jsonl] \
//   [REPLAY_OVERSEER=provider/id] [SUPEREGO_CONFIG=...] \
//     pi -ne -e superego/test/replay.ts -p replay </dev/null
//
// Each review is printed as one line; with REPLAY_OUT every event is also written as JSONL.

import fs from "node:fs";
import {join} from "node:path";

import {type Config, loadConfig, parseConfig} from "../src/config.ts";
import {DIGEST_DEFAULTS} from "../src/digest.ts";
import {judge, overseerContextWindow} from "../src/judge.ts";
import {branchFromJsonl, replay, type ReplayEvent} from "../src/replay.ts";

function sessionFiles(args: string[]): string[] {
	const out: string[] = [];
	for (const a of args) {
		if (fs.statSync(a).isDirectory()) {
			for (const f of fs.readdirSync(a).sort()) if (f.endsWith(".jsonl")) out.push(join(a, f));
		} else out.push(a);
	}
	return out;
}

function line(e: ReplayEvent): string {
	const v = e.action
		? `${e.error ? `no verdict (${e.error})` : `${e.action} ${(e.confidence ?? 0).toFixed(2)}${e.wouldSteer ? " WOULD STEER" : ""}`}${e.reason ? ` · ${e.reason}` : ""}${e.message ? `\n      → ${e.message}` : ""}`
		: "(trigger only)";
	const cost = e.action ? `  [${e.ms} ms, $${(e.costUsd ?? 0).toFixed(4)}, ex ${e.exchanges}, cacheRead ${e.cacheRead ?? 0}/${e.requestTokens ?? "?"}]` : "";
	return `  turn ${String(e.turn).padStart(3)} · ${e.trigger}${e.fired.length > 1 ? ` (+${e.fired.length - 1})` : ""} · ${v}${cost}`;
}

function cwdOf(entries: any[]): string {
	return entries.find((e) => e.type === "session")?.cwd ?? process.cwd();
}

async function replayFile(file: string, config: Config, call?: Parameters<typeof replay>[3]): Promise<ReplayEvent[]> {
	const text = fs.readFileSync(file, "utf8");
	const all = text
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			try {
				return JSON.parse(l);
			} catch {
				return {};
			}
		});
	const d = {...DIGEST_DEFAULTS, sendToolResults: config.sendToolResults, redactPaths: config.redactPaths, cwd: cwdOf(all)};
	console.log(`\n${file}`);
	const r = await replay(branchFromJsonl(text), config, d, {...call, onEvent: (e) => console.log(line(e))});
	const steers = r.events.filter((e) => e.wouldSteer).length;
	const spend = r.events.reduce((n, e) => n + (e.costUsd ?? 0), 0);
	console.log(`  ${r.turns} turns · ${r.events.length} reviews · ${steers} would steer · $${spend.toFixed(4)}`);
	return r.events;
}

// --- pi extension mode -------------------------------------------------------------------
export default function replayExtension(pi: any) {
	pi.on("session_start", async (_e: unknown, ctx: any) => {
		const files = (process.env.REPLAY_SESSIONS ?? "").split(",").filter(Boolean);
		const config = loadConfig().config;
		const spec = process.env.REPLAY_OVERSEER || config.model;
		const out = process.env.REPLAY_OUT;
		const maxReviews = Number(process.env.REPLAY_MAX_REVIEWS ?? "20");
		const contextWindow = overseerContextWindow(ctx.modelRegistry, spec);
		console.log(`replay: overseer ${spec}, max ${maxReviews} reviews per session`);
		try {
			for (const f of sessionFiles(files)) {
				const events = await replayFile(f, config, {
					maxReviews,
					contextWindow,
					call: (systemPrompt, messages) => judge(ctx.modelRegistry, spec, systemPrompt, messages, {timeoutMs: config.timeoutMs, maxTokens: config.maxTokens}),
				});
				if (out) for (const e of events) fs.appendFileSync(out, `${JSON.stringify({session: f, overseer: spec, ...e})}\n`);
			}
		} catch (err) {
			console.error(`replay failed: ${(err as Error)?.stack ?? err}`);
			process.exit(1);
		}
		process.exit(0);
	});
}

// --- bun CLI mode (trigger-only) ---------------------------------------------------------
if ((import.meta as any).main) {
	const args = process.argv.slice(2);
	let config = loadConfig().config;
	const ci = args.indexOf("--config");
	if (ci >= 0) {
		config = parseConfig(JSON.parse(fs.readFileSync(args[ci + 1], "utf8"))).config;
		args.splice(ci, 2);
	}
	const json = args.includes("--json");
	const files = sessionFiles(args.filter((a) => a !== "--json"));
	if (files.length === 0) {
		console.error("usage: bun test/replay.ts [--config file] [--json] <session.jsonl | dir> ...");
		process.exit(2);
	}
	for (const f of files) {
		const events = await replayFile(f, config);
		if (json) for (const e of events) console.log(JSON.stringify({session: f, ...e}));
	}
}
