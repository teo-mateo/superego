export interface ModelInfo {
	provider: string;
	id: string;
	name?: string;
}

export interface ModelChoice {
	provider: string;
	modelId: string;
	fullId: string;
	name?: string;
	current: boolean;
}

/** Current overseer first, then provider/model for a short, predictable list. */
export function modelChoices(models: readonly ModelInfo[], current: string): ModelChoice[] {
	return models
		.map((model) => {
			const fullId = `${model.provider}/${model.id}`;
			return {provider: model.provider, modelId: model.id, fullId, name: model.name, current: fullId === current};
		})
		.sort((a, b) => Number(b.current) - Number(a.current) || a.fullId.localeCompare(b.fullId));
}

/** Search both sides of provider/model as well as the display name. */
export function modelSearchText(model: ModelChoice): string {
	return `${model.provider} ${model.fullId} ${model.modelId} ${model.name ?? ""}`;
}

const MAX_VISIBLE = 10;

/** A searchable model list using pi-tui's input, fuzzy matching, and width helpers. */
export function modelPickerComponent(
	ui: any,
	models: readonly ModelInfo[],
	current: string,
	tuiInstance: any,
	theme: any,
	keybindings: any,
	done: (result: string | undefined) => void,
): any {
	const choices = modelChoices(models, current);
	const search = new ui.Input({prompt: "Search: ", placeholder: "provider/model"});
	let filtered = choices;
	let selectedIndex = Math.max(0, choices.findIndex((choice) => choice.current));
	let focused = false;
	const request = () => tuiInstance.requestRender();
	const choose = () => {
		const choice = filtered[selectedIndex];
		if (choice) done(choice.fullId);
	};
	const move = (delta: number) => {
		if (!filtered.length) return;
		selectedIndex = (selectedIndex + delta + filtered.length) % filtered.length;
		request();
	};
	const filter = () => {
		const query = search.getValue();
		filtered = query ? ui.fuzzyFilter(choices, query, modelSearchText) : choices;
		selectedIndex = query ? 0 : Math.min(selectedIndex, Math.max(0, filtered.length - 1));
		request();
	};
	const render = (width: number): string[] => {
		const w = Math.max(1, width);
		const lines = [
			theme.fg("accent", theme.bold("Overseer model")),
			theme.fg("muted", `${choices.length} model${choices.length === 1 ? "" : "s"} with credentials`),
			...search.render(w),
			"",
		];
		if (!filtered.length) {
			lines.push(theme.fg("muted", "  No matching models"));
		} else {
			const start = Math.max(0, Math.min(selectedIndex - Math.floor(MAX_VISIBLE / 2), filtered.length - MAX_VISIBLE));
			const end = Math.min(start + MAX_VISIBLE, filtered.length);
			for (let i = start; i < end; i++) {
				const choice = filtered[i];
				const cursor = i === selectedIndex ? theme.fg("accent", "→ ") : "  ";
				const marker = choice.current ? theme.fg("accent", "✓ ") : "  ";
				lines.push(`${cursor}${marker}${choice.fullId}`);
			}
			if (start > 0 || end < filtered.length) lines.push(theme.fg("dim", `  (${selectedIndex + 1}/${filtered.length})`));
		}
		lines.push("", theme.fg("dim", "Type to search · ↑↓ navigate · Enter select · Esc cancel"));
		return lines.map((line) => ui.truncateToWidth(line, w, ""));
	};
	return {
		capturesViewportInput: true,
		get focused() {
			return focused;
		},
		set focused(value: boolean) {
			focused = value;
			search.focused = value;
		},
		render,
		invalidate() {
			search.invalidate();
		},
		handleInput(data: string): void {
			if (keybindings.matches(data, "tui.select.cancel") || data === "\x1b") {
				done(undefined);
				return;
			}
			if (keybindings.matches(data, "tui.select.up")) {
				move(-1);
				return;
			}
			if (keybindings.matches(data, "tui.select.down")) {
				move(1);
				return;
			}
			if (keybindings.matches(data, "tui.select.confirm") || data === "\r" || data === "\n") {
				choose();
				return;
			}
			const pageIndex = ui.getSelectPageIndex?.(keybindings, data, selectedIndex, filtered.length, MAX_VISIBLE);
			if (pageIndex !== undefined) {
				selectedIndex = pageIndex;
				request();
				return;
			}
			search.handleInput(data);
			filter();
		},
	};
}
