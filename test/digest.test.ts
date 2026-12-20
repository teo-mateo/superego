import {describe, expect, test} from "bun:test";

import {
	DIGEST_DEFAULTS,
	type DigestOptions,
	digestTurn,
	elideMiddle,
	globToRegExp,
	redactText,
	touchesRedactedPath,
} from "../src/digest.ts";

const HOME = "/home/u";
const opts = (o: Partial<DigestOptions> = {}): DigestOptions => ({
	...DIGEST_DEFAULTS,
	sendToolResults: true,
	redactPaths: ["**/.env*", "**/*.pem", `${HOME}/.pgpass`],
	cwd: "/proj",
	...o,
});

const call = (id: string, name: string, args: unknown) => ({type: "toolCall", id, name, arguments: args});
const result = (id: string, name: string, text: string, isError = false) => ({toolCallId: id, toolName: name, content: [{type: "text", text}], isError});

describe("elideMiddle", () => {
	test("short text is unchanged", () => expect(elideMiddle("abc", 10)).toBe("abc"));
	test("long text keeps head and tail within the limit", () => {
		const s = `HEAD${"x".repeat(5000)}TAIL`;
		const e = elideMiddle(s, 200);
		expect(e.length).toBeLessThanOrEqual(200);
		expect(e.startsWith("HEAD")).toBe(true);
		expect(e.endsWith("TAIL")).toBe(true);
		expect(e).toContain("chars elided");
	});
});

describe("digestTurn", () => {
	test("full turn: thinking, said, call, result", () => {
		const d = digestTurn(
			41,
			{
				role: "assistant",
				content: [
					{type: "thinking", thinking: "The parser test fails; rerun it."},
					{type: "text", text: "Running the tests."},
					call("c1", "bash", {command: "npm test -- parser"}),
				],
			},
			[result("c1", "bash", "FAIL parser.test.ts", true)],
			opts(),
		);
		expect(d).toBe(
			[
				"--- turn 41 ---",
				"THINKING: The parser test fails; rerun it.",
				"SAID: Running the tests.",
				'CALL bash {"command":"npm test -- parser"}',
				"RESULT bash ERROR: FAIL parser.test.ts",
			].join("\n"),
		);
	});

	test("turn without thinking (seen in M0) has no THINKING line", () => {
		const d = digestTurn(1, {content: [call("c1", "bash", {command: "ls"})]}, [result("c1", "bash", "a\nb")], opts());
		expect(d).not.toContain("THINKING");
		expect(d).toContain("CALL bash");
	});

	test("thinking gets its budget, results are head+tail", () => {
		const long = `${"t".repeat(4000)}`;
		const out = `START${"o".repeat(5000)}END`;
		const d = digestTurn(2, {content: [{type: "thinking", thinking: long}, call("c1", "bash", {command: "x"})]}, [result("c1", "bash", out)], opts());
		const thinkingLine = d.split("\n").find((l) => l.startsWith("THINKING"))!;
		expect(thinkingLine.length).toBeLessThanOrEqual("THINKING: ".length + 1500);
		const resultLine = d.split("\n").find((l) => l.startsWith("RESULT"))!;
		expect(resultLine).toContain("START");
		expect(resultLine).toContain("END");
		expect(resultLine.length).toBeLessThan(700);
	});

	test("long args are capped", () => {
		const d = digestTurn(3, {content: [call("c1", "write", {path: "a.ts", content: "z".repeat(2000)})]}, [], opts());
		const line = d.split("\n").find((l) => l.startsWith("CALL"))!;
		expect(line.length).toBeLessThanOrEqual("CALL write ".length + 300);
	});

	test("sendToolResults false keeps only name, size and error flag", () => {
		const d = digestTurn(4, {content: [call("c1", "bash", {command: "cat log"})]}, [result("c1", "bash", "secret body", true)], opts({sendToolResults: false}));
		expect(d).toContain("RESULT bash ERROR (11 chars)");
		expect(d).not.toContain("secret body");
	});

	test("result of a call touching a redacted path is withheld", () => {
		const d = digestTurn(
			5,
			{content: [call("c1", "read", {path: "config/.env.local"}), call("c2", "bash", {command: "cat keys/server.pem"}), call("c3", "read", {path: "README.md"})]},
			[result("c1", "read", "DB=1"), result("c2", "bash", "MIIBOgIBAAJB"), result("c3", "read", "hello")],
			opts(),
		);
		expect(d).toContain("RESULT read: [redacted: touches a redactPaths match]");
		expect(d).toContain("RESULT bash: [redacted: touches a redactPaths match]");
		expect(d).toContain("RESULT read: hello");
		expect(d).not.toContain("DB=1");
		expect(d).not.toContain("MIIBOgIBAAJB");
	});

	test("error stop is reported", () => {
		const d = digestTurn(6, {content: [], stopReason: "error", errorMessage: "rate limited"}, [], opts());
		expect(d).toContain("STOP: error rate limited");
	});

	test("empty turn is marked", () => {
		expect(digestTurn(7, {content: []}, [], opts())).toBe("--- turn 7 ---\n(empty turn)");
	});

	test("secrets in results, args and thinking are masked", () => {
		const key = "sk-abcdefghijklmnopqrstuvwxyz123456";
		const d = digestTurn(
			8,
			{content: [{type: "thinking", thinking: `use key ${key}`}, call("c1", "bash", {command: `curl -H 'Authorization: Bearer abcdefghijklmnop123'`})]},
			[result("c1", "bash", "OPENAI_API_KEY=sk-zzzzzzzzzzzzzzzzzzzzzzzz\nok")],
			opts(),
		);
		expect(d).not.toContain(key);
		expect(d).not.toContain("abcdefghijklmnop123");
		expect(d).not.toContain("sk-zzzz");
		expect(d).toContain("[redacted]");
	});
});

describe("redactText", () => {
	const cases: [string, string][] = [
		["ghp_" + "a".repeat(36), "a".repeat(36)],
		["AKIAABCDEFGHIJKLMNOP", "ABCDEFGHIJKLMNOP"],
		["postgres://notes:hunter2@dbhost/notes", "hunter2"],
		["export DB_PASSWORD=hunter2", "hunter2"],
		['{"api_key": "abcd1234efgh"}', "abcd1234efgh"],
		["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "dozjg"],
		["-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "MIIE"],
	];
	for (const [input, leak] of cases) {
		test(`masks ${leak}`, () => expect(redactText(input)).not.toContain(leak));
	}
	test("ordinary text is untouched", () => {
		const s = "Ran npm test; 3 passed. The key insight is the parser. PATH=/usr/bin";
		expect(redactText(s)).toBe(s);
	});
});

describe("globs", () => {
	test("** prefix matches at any depth, including the bare name", () => {
		const re = globToRegExp("**/.env*", HOME);
		for (const p of [".env", "a/.env.local", "/x/y/.env"]) expect(re.test(p)).toBe(true);
		expect(re.test("a/env")).toBe(false);
		expect(re.test("a/.envy/x")).toBe(false);
	});
	test("~ expands and * stays in one segment", () => {
		expect(globToRegExp("~/.pgpass", HOME).test(`${HOME}/.pgpass`)).toBe(true);
		expect(globToRegExp("/a/*.pem", HOME).test("/a/b/c.pem")).toBe(false);
		expect(globToRegExp("/a/**/*.pem", HOME).test("/a/b/c.pem")).toBe(true);
	});
	test("relative call paths resolve against cwd", () => {
		expect(touchesRedactedPath("read", {path: "keys/server.pem"}, ["/proj/keys/*.pem"], "/proj", HOME)).toBe(true);
		expect(touchesRedactedPath("bash", {command: "ls -la src"}, ["**/.env*"], "/proj", HOME)).toBe(false);
	});
});

describe("code of edits and writes", () => {
	const O = {...DIGEST_DEFAULTS, sendToolResults: true, redactPaths: ["**/.env*"], cwd: "/proj"};
	test("edit shows path, old length and the new text, not the old text", () => {
		const msg = {role: "assistant", content: [{type: "toolCall", id: "c1", name: "edit", arguments: {path: "a.py", edits: [{oldText: "OLD SECRET-ISH", newText: "def f():\n    return 1"}]}}]};
		const d = digestTurn(1, msg, [], O);
		expect(d).toContain("CALL edit a.py (1 edit):");
		expect(d).toContain("replaces 14 chars with:");
		expect(d).toContain("    |     return 1");
		expect(d).not.toContain("OLD SECRET-ISH");
	});
	test("write shows the content; long code is elided to codeChars", () => {
		const content = "x = 1\n".repeat(1000);
		const d = digestTurn(1, {role: "assistant", content: [{type: "toolCall", id: "c1", name: "write", arguments: {path: "b.py", content}}]}, [], O);
		expect(d).toContain(`CALL write b.py (${content.length} chars):`);
		expect(d.length).toBeLessThan(4000);
	});
	test("redacted paths never show code", () => {
		const d = digestTurn(1, {role: "assistant", content: [{type: "toolCall", id: "c1", name: "write", arguments: {path: ".env", content: "KEY=abc"}}]}, [], O);
		expect(d).not.toContain("KEY=abc");
	});
});

test("an edit of a redacted path never shows its text", () => {
	const d = digestTurn(1, {role: "assistant", content: [call("c1", "edit", {path: "/proj/.env.local", edits: [{oldText: "A=1", newText: "A=2"}]})]}, [], opts());
	expect(d).toContain("CALL edit /proj/.env.local [content redacted");
	expect(d).not.toContain("A=2");
	expect(d).not.toContain("A=1");
});

test("compactDigest keeps the header, one line per call and errors", async () => {
	const {compactDigest} = await import("../src/digest.ts");
	const d = "--- turn 4 ---\nTHINKING: long thoughts\nCALL bash {\"command\":\"pytest\"}\nCALL edit a.py (1 edit):\n  [1] replaces 3 chars with:\n    | x = 1\nRESULT bash ERROR: 2 failed\nRESULT edit: ok";
	expect(compactDigest(d)).toBe("--- turn 4 ---\nCALL bash {\"command\":\"pytest\"}\nCALL edit a.py (1 edit):\nRESULT bash ERROR: 2 failed");
});
