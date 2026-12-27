import {describe, expect, test} from "bun:test";

import {modelChoices, modelSearchText} from "../src/model-picker.ts";

describe("model picker choices", () => {
	test("current overseer is first and marked, and search text includes identifiers and name", () => {
		const choices = modelChoices(
			[
				{provider: "zeta", id: "last"},
				{provider: "cloud", id: "other", name: "Other model"},
				{provider: "cloud", id: "current", name: "Current model"},
			],
			"cloud/current",
		);
		expect(choices.map((choice) => choice.fullId)).toEqual(["cloud/current", "cloud/other", "zeta/last"]);
		expect(choices[0].current).toBe(true);
		expect(modelSearchText(choices[0])).toContain("cloud/current");
		expect(modelSearchText(choices[0])).toContain("current");
		expect(modelSearchText(choices[0])).toContain("Current model");
	});

	test("model ids containing slashes remain intact", () => {
		const [choice] = modelChoices([{provider: "openrouter", id: "vendor/model"}], "");
		expect(choice.fullId).toBe("openrouter/vendor/model");
		expect(choice.modelId).toBe("vendor/model");
		expect(modelSearchText(choice)).toContain("openrouter/vendor/model");
	});
});
