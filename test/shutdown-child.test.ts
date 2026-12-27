import {expect, test} from "bun:test";
import {execFileSync} from "node:child_process";
import {join} from "node:path";

function run(mode: "shutdown" | "stale") {
	const output = execFileSync("bun", [join(import.meta.dir, "shutdown-child.ts"), mode], {encoding: "utf8", timeout: 5000});
	return JSON.parse(output.trim().split("\n").at(-1)!);
}

test("stale chat shutdown is contained in a child runtime", () => {
	const shutdown = run("shutdown");
	expect(shutdown).toEqual({handler: true, appendCalls: 0, unhandled: []});

	const stale = run("stale");
	expect(stale.unhandled).toEqual([]);
}, 10000);
