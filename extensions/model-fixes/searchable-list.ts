/**
 * A list widget that filters as you type, with a plain select fallback when
 * the session has no TUI.
 */
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Input,
	SelectList,
	Spacer,
	Text,
	fuzzyFilter,
	getKeybindings,
	type SelectItem,
	type SelectListTheme,
	type TUI,
} from "@earendil-works/pi-tui";

/** One selectable row. `detail` is optional text that the search also matches. */
export interface ListRow {
	value: string;
	label: string;
	detail?: string;
}

const LIST_VISIBLE_ROWS = 12;

function selectListTheme(theme: Theme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("muted", text),
		noMatch: (text) => theme.fg("warning", text),
	};
}

/** Return the items that match the filter, matched on value and label first. */
export function filterItems(items: SelectItem[], filter: string): SelectItem[] {
	const trimmed = filter.trim();
	if (!trimmed) return [...items];
	const text = (item: SelectItem, withDetail: boolean) =>
		`${item.value} ${item.label}${withDetail ? ` ${item.description ?? ""}` : ""}`;
	const primary = fuzzyFilter(items, trimmed, (item) => text(item, false));
	if (primary.length > 0) return primary;
	return fuzzyFilter(items, trimmed, (item) => text(item, true));
}

class FuzzySelectList extends SelectList {
	setFilter(filter: string): void {
		const self = this as unknown as {
			items: SelectItem[];
			filteredItems: SelectItem[];
			selectedIndex: number;
		};
		self.filteredItems = filterItems(self.items, filter);
		self.selectedIndex = 0;
	}
}

class SearchableListComponent extends Container {
	capturesViewportInput = true;
	private listTui: TUI;
	private list: FuzzySelectList;
	private searchInput: Input;
	private listFocused = false;

	constructor(
		tui: TUI,
		theme: Theme,
		title: string,
		rows: ListRow[],
		done: (value: string | undefined) => void,
		footer = "type to search · ↑↓ navigate · enter select · esc cancel",
	) {
		super();
		this.listTui = tui;
		this.searchInput = new Input({ placeholder: "Type to search…" });
		this.list = new FuzzySelectList(
			rows.map((row) => ({ value: row.value, label: row.label, description: row.detail })),
			LIST_VISIBLE_ROWS,
			selectListTheme(theme),
			{ minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 72 },
		);
		this.list.onSelect = (item) => done(item.value);
		this.list.onCancel = () => done(undefined);

		this.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
		this.addChild(new Text(theme.fg("accent", theme.bold(title)), 0, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", `  ${footer}`), 0, 0));
		this.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
		this.list.setFilter("");
	}

	get focused(): boolean {
		return this.listFocused;
	}

	set focused(value: boolean) {
		this.listFocused = value;
		this.searchInput.focused = value;
	}

	handleInput(keyData: string): void {
		const keybindings = getKeybindings();
		const navigation =
			keybindings.matches(keyData, "tui.select.up") ||
			keybindings.matches(keyData, "tui.select.down") ||
			keybindings.matches(keyData, "tui.select.pageUp") ||
			keybindings.matches(keyData, "tui.select.pageDown") ||
			keybindings.matches(keyData, "tui.select.confirm") ||
			keybindings.matches(keyData, "tui.select.cancel");
		if (navigation) {
			this.list.handleInput(keyData);
		} else {
			this.searchInput.handleInput(keyData);
			this.list.setFilter(this.searchInput.getValue());
		}
		this.listTui.requestRender();
	}
}

/** Show the searchable list and return the picked value, or undefined on cancel. */
export async function searchableList(
	ctx: ExtensionCommandContext,
	title: string,
	rows: readonly ListRow[],
	footer?: string,
): Promise<string | undefined> {
	if (ctx.mode !== "tui") {
		const options = rows.map((row) => row.label);
		const picked = await ctx.ui.select(title, options);
		if (picked === undefined) return undefined;
		const index = options.indexOf(picked);
		return index < 0 ? picked : rows[index].value;
	}
	return ctx.ui.custom<string | undefined>(
		(tui, theme, _keybindings, done) =>
			new SearchableListComponent(tui, theme, title, rows as ListRow[], done, footer),
	);
}
