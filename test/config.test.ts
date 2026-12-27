import {describe, expect, test} from "bun:test";
import fs from "node:fs";
import {homedir, tmpdir} from "node:os";
import {join} from "node:path";

import {DEFAULTS, loadConfig, parseConfig, resolveMode, saveConfig, splitModel} from "../src/config.ts";

describe("parseConfig", () => {
	test("missing config gives defaults", () => {
		const {config, warnings} = parseConfig(undefined);
		expect(config).toEqual(DEFAULTS);
		expect(warnings).toEqual([]);
	});

	test("valid keys override, trigger keys merge one by one", () => {
		const {config, warnings} = parseConfig({model: "mistral-vibe/mistral-large-4", maxSteers: 0, triggers: {cadence: 4}});
		expect(warnings).toEqual([]);
		expect(config.model).toBe("mistral-vibe/mistral-large-4");
		expect(config.maxSteers).toBe(0);
		expect(config.triggers.cadence).toBe(4);
		expect(config.triggers.repeatCall).toBe(DEFAULTS.triggers.repeatCall);
	});

	test("invalid values fall back and are reported", () => {
		const {config, warnings} = parseConfig({defaultMode: "loud", minConfidence: 3, timeoutMs: 0, triggers: {cadence: -1}, redactPaths: [1]});
		expect(config.defaultMode).toBe("off");
		expect(config.minConfidence).toBe(DEFAULTS.minConfidence);
		expect(config.timeoutMs).toBe(DEFAULTS.timeoutMs);
		expect(config.triggers.cadence).toBe(DEFAULTS.triggers.cadence);
		expect(config.redactPaths).toEqual(DEFAULTS.redactPaths);
		expect(warnings.sort()).toEqual(["defaultMode", "minConfidence", "redactPaths", "timeoutMs", "triggers.cadence"]);
	});

	test("non-object root is rejected", () => {
		expect(parseConfig([1, 2]).warnings).toEqual(["<root>"]);
	});

	test("auditPath expands ~", () => {
		expect(parseConfig({auditPath: "~/x.jsonl"}).config.auditPath).toBe(join(homedir(), "x.jsonl"));
	});

	test("defaults are not shared between calls", () => {
		parseConfig(undefined).config.redactPaths.push("mutated");
		expect(parseConfig(undefined).config.redactPaths).not.toContain("mutated");
		expect(DEFAULTS.redactPaths).not.toContain("mutated");
	});
});

describe("resolveMode", () => {
	const cfg = {...DEFAULTS, defaultMode: "watch" as const};
	test("flag beats env beats config", () => {
		expect(resolveMode("steer", "off", cfg)).toBe("steer");
		expect(resolveMode(undefined, "off", cfg)).toBe("off");
		expect(resolveMode(undefined, undefined, cfg)).toBe("watch");
	});
	test("unknown values are skipped, case and spaces ignored", () => {
		expect(resolveMode("loud", " STEER ", cfg)).toBe("steer");
		expect(resolveMode("", "", cfg)).toBe("watch");
	});
});

test("splitModel splits at the first slash only", () => {
	expect(splitModel("openrouter/deepseek/deepseek-v4")).toEqual({provider: "openrouter", id: "deepseek/deepseek-v4"});
	expect(splitModel("nomodel")).toBeUndefined();
	expect(splitModel("/x")).toBeUndefined();
	expect(splitModel("x/")).toBeUndefined();
});

describe("load and save", () => {
	const dir = fs.mkdtempSync(join(tmpdir(), "superego-config-"));
	const path = join(dir, "sub", "superego.json");

	test("missing file gives defaults", () => {
		expect(loadConfig(path).config).toEqual(DEFAULTS);
	});

	test("save merges into the existing file and keeps unknown keys", () => {
		fs.mkdirSync(join(dir, "sub"), {recursive: true});
		fs.writeFileSync(path, JSON.stringify({future: 1, maxSteers: 2}));
		saveConfig({model: "a/b"}, path);
		expect(JSON.parse(fs.readFileSync(path, "utf8"))).toEqual({future: 1, maxSteers: 2, model: "a/b"});
		const {config} = loadConfig(path);
		expect(config.model).toBe("a/b");
		expect(config.maxSteers).toBe(2);
	});

	test("missing file is created", () => {
		const missing = join(dir, "missing", "config.json");
		const result = saveConfig({model: "a/b"}, missing);
		expect(result).toMatchObject({ok: true});
		expect(JSON.parse(fs.readFileSync(missing, "utf8"))).toEqual({model: "a/b"});
	});

	test("save follows a symlink instead of replacing it", () => {
		const target = join(dir, "symlink-target.json");
		const link = join(dir, "symlink-config.json");
		fs.writeFileSync(target, JSON.stringify({future: 1}));
		fs.symlinkSync("symlink-target.json", link);
		const result = saveConfig({model: "a/b"}, link);
		expect(result).toMatchObject({ok: true});
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({future: 1, model: "a/b"});
	});

	test("save preserves the existing file mode", () => {
		const privatePath = join(dir, "private.json");
		const previousUmask = process.umask(0o022);
		try {
			fs.writeFileSync(privatePath, JSON.stringify({future: 1}), {mode: 0o600});
			fs.chmodSync(privatePath, 0o600);
			const result = saveConfig({model: "a/b"}, privatePath);
			expect(result).toMatchObject({ok: true});
			expect(fs.statSync(privatePath).mode & 0o777).toBe(0o600);
		} finally {
			process.umask(previousUmask);
		}
	});

	test("unparseable file falls back with a warning", () => {
		fs.writeFileSync(path, "{nope");
		expect(loadConfig(path).warnings).toEqual(["<unparseable json>"]);
	});

	test("unparseable file is preserved and save is refused", () => {
		const broken = "{nope";
		fs.writeFileSync(path, broken);
		const result = saveConfig({model: "a/b"}, path);
		expect(result).toMatchObject({ok: false});
		expect(fs.readFileSync(path, "utf8")).toBe(broken);
	});
});
