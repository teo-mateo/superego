import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import superego from "../index.ts";

const mode = process.argv[2] === "stale" ? "stale" : "shutdown";
const dir = fs.mkdtempSync(join(tmpdir(), "shutdown-child-"));
process.env.SUPEREGO_CONFIG = join(dir, "config.json");
delete process.env.PI_SUPEREGO;
fs.writeFileSync(process.env.SUPEREGO_CONFIG, JSON.stringify({model: "cloud/overseer", readTools: false, auditPath: join(dir, "audit.jsonl")}));

const handlers = new Map<string, (event: any, ctx: any) => any>();
const unhandled: string[] = [];
process.on("unhandledRejection", (e: any) => unhandled.push(String(e?.message ?? e)));
let stale = false;
let appendCalls = 0;
const api = {
	on: (name: string, handler: (event: any, ctx: any) => any) => handlers.set(name, handler),
	registerFlag() {},
	registerCommand() {},
	registerShortcut() {},
	registerEntryRenderer() {},
	registerMessageRenderer() {},
	appendEntry: () => {
		appendCalls++;
		if (stale) throw new Error("stale append");
	},
	getFlag: () => "watch",
};

let comp: any;
let markStarted!: () => void;
const started = new Promise<void>((resolve) => (markStarted = resolve));
let release!: (value: any) => void;
const model = new Promise<any>((resolve) => (release = resolve));
const ctx = {
	get hasUI() {
		if (stale) throw new Error("stale context");
		return true;
	},
	cwd: dir,
	model: {},
	ui: {
		notify() {},
		setStatus() {},
		custom: (factory: any, options: any) => {
			comp = factory({requestRender() {}}, {fg: (_c: string, t: string) => t, bold: (t: string) => t}, {}, () => {});
			options.onHandle({focus() {}, isHidden: () => false});
			return new Promise(() => {});
		},
	},
	sessionManager: {getSessionId: () => "session", getBranch: () => []},
	modelRegistry: {
		find: () => ({}),
		complete: () => {
			markStarted();
			return model;
		},
	},
};

try {
	const ext = await superego(api as any);
	await handlers.get("session_start")?.({}, ctx);
	await ext.command("chat", ctx);
	comp.actions.chat("question");
	await Promise.race([started, Bun.sleep(100)]);
	const shutdown = handlers.get("session_shutdown");
	if (mode === "shutdown") shutdown?.({}, ctx);
	stale = true;
	release({content: [{type: "text", text: "late answer"}], stopReason: "stop", usage: {cost: {total: 0}}});
	await Bun.sleep(30);
	console.log(JSON.stringify({handler: typeof shutdown === "function", appendCalls, unhandled}));
} catch (e) {
	console.log(JSON.stringify({error: String((e as Error)?.message ?? e), appendCalls, unhandled}));
}
process.exit(0);
