import {describe, expect, test} from "bun:test";
import fs from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import superego from "../index.ts";
import {DIGEST_DEFAULTS} from "../src/digest.ts";
import {promptMessage} from "../src/prompt.ts";
import {rebuildState} from "../src/state.ts";

const firstPrompt = "FIRST_GOAL do it";

async function scenario(command: "tell" | "chat" | "goal") {
	const dir = fs.mkdtempSync(join(tmpdir(), "preprompt-test-"));
	const oldConfig = process.env.SUPEREGO_CONFIG;
	const oldMode = process.env.PI_SUPEREGO;
	process.env.SUPEREGO_CONFIG = join(dir, "config.json");
	delete process.env.PI_SUPEREGO;
	fs.writeFileSync(process.env.SUPEREGO_CONFIG, JSON.stringify({model: "cloud/overseer", readTools: false, auditPath: join(dir, "audit.jsonl")}));
	try {
		const branch: any[] = [];
		const handlers = new Map<string, any[]>();
		const api = {
			on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
			registerFlag() {},
			registerCommand() {},
			registerShortcut() {},
			registerEntryRenderer() {},
			registerMessageRenderer() {},
			appendEntry: (customType: string, data: unknown) => branch.push({type: "custom", customType, data}),
			getFlag: () => "plan",
		};
		const briefRequests: any[][] = [];
		const ctx = {
			hasUI: false,
			cwd: dir,
			model: {provider: "local", id: "worker"},
			sessionManager: {getSessionId: () => "session", getBranch: () => branch},
			modelRegistry: {
				find: () => ({}),
				complete: async (_model: unknown, context: any) => {
					const last = context.messages.at(-1);
					const text = typeof last.content === "string" ? last.content : "";
					if (text.startsWith("CHAT ")) return {content: [{type: "text", text: "chat answer"}], stopReason: "stop", usage: {cost: {total: 0}}};
					briefRequests.push(context.messages);
					return {content: [{type: "text", text: '{"brief":"1. Do it","notes":""}'}], stopReason: "stop", usage: {cost: {total: 0}}};
				},
			},
		};
		const emit = async (name: string, event: any) => {
			let last: any;
			for (const handler of handlers.get(name) ?? []) last = await handler(event, ctx);
			return last;
		};
		const ext: any = await superego(api as any);
		await emit("session_start", {reason: "startup"});
		if (command === "tell") await ext.command("tell pre-prompt note", ctx);
		if (command === "chat") await ext.command("chat pre-prompt question", ctx);
		if (command === "goal") await ext.command("goal EXPLICIT_GOAL", ctx);
		await emit("before_agent_start", {prompt: firstPrompt, systemPrompt: "base"});
		await emit("message_end", {message: {role: "user", content: firstPrompt}});
		branch.push({type: "message", message: {role: "user", content: firstPrompt}});
		const d = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: [], cwd: dir};
		return {ext, briefRequests, rebuilt: rebuildState(branch, d)};
	} finally {
		if (oldConfig === undefined) delete process.env.SUPEREGO_CONFIG;
		else process.env.SUPEREGO_CONFIG = oldConfig;
		if (oldMode === undefined) delete process.env.PI_SUPEREGO;
		else process.env.PI_SUPEREGO = oldMode;
	}
}

describe("pre-prompt commands and the first brief", () => {
	for (const command of ["tell", "chat", "goal"] as const) {
		test(`${command} keeps the goal, brief, and rebuild consistent`, async () => {
			const {ext, briefRequests, rebuilt} = await scenario(command);
			const expectedGoal = command === "goal" ? "EXPLICIT_GOAL" : firstPrompt;
			const request = JSON.stringify(briefRequests[0]);
			expect(request).toContain(expectedGoal);
			if (command === "goal") expect(briefRequests[0].some((m: any) => m.content === promptMessage(firstPrompt, 1))).toBe(true);
			expect(ext.state.goalBase).toBe(expectedGoal);
			expect(ext.state.goalLater).toEqual(command === "goal" ? [firstPrompt] : []);
			expect(ext.state.brief?.inserted).toBe(true);
			expect(ext.state.conversation.some((m: any) => m.text === ext.state.brief?.request)).toBe(true);
			expect(rebuilt.conversation).toEqual(ext.state.conversation);
			expect(rebuilt.brief?.inserted).toBe(true);
			expect(rebuilt.goalBase).toBe(ext.state.goalBase);
			expect(rebuilt.goalLater).toEqual(ext.state.goalLater);
		});
	}
});
