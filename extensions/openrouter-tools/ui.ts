/**
 * Interactive list widgets and the /openrouter configuration screens.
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
import {
	BASE_URL,
	PROVIDER,
	REQUEST_TIMEOUT_MS,
	stripRoutingSuffixes,
} from "./config.js";
import { requestJson } from "./http.js";

export interface ListRow {
	value: string;
	label: string;
	detail?: string;
}

const LIST_VISIBLE_ROWS = 12;
export const CUSTOM_VALUE = "__custom_value__";
const CUSTOM_PROVIDER_VALUE = "__custom_provider__";

function selectListTheme(theme: Theme): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("muted", text),
		noMatch: (text) => theme.fg("warning", text),
	};
}

class FuzzySelectList extends SelectList {
	setFilter(filter: string): void {
		const self = this as unknown as {
			items: SelectItem[];
			filteredItems: SelectItem[];
			selectedIndex: number;
		};
		const trimmed = filter.trim();
		const text = (item: SelectItem, withDetail: boolean) =>
			`${item.value} ${item.label}${withDetail ? ` ${item.description ?? ""}` : ""}`;
		if (!trimmed) {
			self.filteredItems = [...self.items];
		} else {
			const primary = fuzzyFilter(self.items, trimmed, (item) => text(item, false));
			self.filteredItems = primary.length > 0
				? primary
				: fuzzyFilter(self.items, trimmed, (item) => text(item, true));
		}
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

/** Run the bounded searchable list and return the chosen value, or undefined. */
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

/** Plain rows for literal option values. */
export function valueRows(values: readonly string[]): ListRow[] {
	return values.map((value) => ({ value, label: value }));
}

/** Show the canonical model picker and return the selected model ID. */
export async function selectCanonicalModel(
	ctx: ExtensionCommandContext,
	title: string,
): Promise<string | undefined> {
	const ids = new Set<string>();
	for (const model of ctx.modelRegistry.getModelsOfType("chat", PROVIDER)) {
		if (model.id.startsWith("@preset/")) continue;
		ids.add(stripRoutingSuffixes(model.id));
	}
	const rows: ListRow[] = [...ids].sort().map((id) => ({ value: id, label: id }));
	if (rows.length === 0) rows.push({ value: CUSTOM_VALUE, label: "Custom ID…", detail: "enter a model ID manually" });
	const picked = await searchableList(ctx, title, rows);
	if (picked === undefined) return undefined;
	if (picked === CUSTOM_VALUE) {
		const entered = await ctx.ui.input("Model ID");
		return entered?.trim() ? stripRoutingSuffixes(entered.trim()) : undefined;
	}
	return picked;
}

function endpointRows(payload: unknown): ListRow[] {
	if (typeof payload !== "object" || payload === null) return [];
	const data = (payload as { data?: unknown }).data;
	if (typeof data !== "object" || data === null) return [];
	const endpoints = (data as { endpoints?: unknown }).endpoints;
	if (!Array.isArray(endpoints)) return [];
	const byTag = new Map<string, string>();
	for (const endpoint of endpoints) {
		if (typeof endpoint !== "object" || endpoint === null) continue;
		const record = endpoint as { tag?: unknown; provider_name?: unknown };
		const tag = typeof record.tag === "string" ? record.tag.trim() : "";
		if (!tag || byTag.has(tag)) continue;
		byTag.set(tag, typeof record.provider_name === "string" ? record.provider_name : tag);
	}
	return [...byTag].map(([tag, provider]) => ({ value: tag, label: tag, detail: provider }));
}

/** List the provider endpoint tags that a model offers. */
export async function providerRows(
	ctx: ExtensionCommandContext,
	canonicalId: string,
): Promise<ListRow[]> {
	const custom: ListRow = { value: CUSTOM_PROVIDER_VALUE, label: "Custom provider slug…", detail: "type a provider slug manually" };
	const bare = canonicalId.startsWith(`${PROVIDER}/`) ? canonicalId.slice(PROVIDER.length + 1) : canonicalId;
	const id = stripRoutingSuffixes(bare);
	try {
		const key = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
		const payload = await requestJson("GET", `/models/${id}/endpoints`, {
			baseUrl: BASE_URL,
			timeoutMs: REQUEST_TIMEOUT_MS,
			key,
		});
		const rows = endpointRows(payload);
		if (rows.length === 0) throw new Error(`no endpoints for ${id}`);
		return [...rows, custom];
	} catch (error) {
		ctx.ui.notify(`OpenRouter did not list providers for ${id}: ${error instanceof Error ? error.message : String(error)}`, "warning");
		return [custom];
	}
}

/** Pick one value for a key, or return undefined to cancel. */
async function pickValue(
	ctx: ExtensionCommandContext,
	key: string,
	rows: readonly ListRow[],
	title: string,
): Promise<string | undefined> {
	const picked = await searchableList(ctx, `${title} for ${key}`, rows);
	if (picked === undefined) return undefined;
	if (picked === CUSTOM_VALUE || picked === CUSTOM_PROVIDER_VALUE) {
		const entered = await ctx.ui.input("Value", "");
		if (entered === undefined) return undefined;
		return entered.trim() ? entered.trim() : undefined;
	}
	return picked;
}

/**
 * Edit a model-to-value map. The editor lists entries and offers Add, Edit,
 * Remove, and Back. An empty picked value removes the entry. A blank custom
 * value does not save.
 */
export async function editStringMap(
	ctx: ExtensionCommandContext,
	title: string,
	entries: Record<string, string>,
	valueRowFactory: (key: string) => Promise<ListRow[]> | ListRow[],
): Promise<Record<string, string>> {
	const map: Record<string, string> = { ...entries };
	const addValue = "__list_add__";
	const backValue = "__list_done__";
	while (true) {
		const rows: ListRow[] = [
			...Object.entries(map).map(([key, value]) => ({
				value: key,
				label: `${key} = ${value}`,
				detail: "select to edit or remove",
			})),
			{ value: addValue, label: "Add…", detail: "pick a model and a value" },
			{ value: backValue, label: "Back", detail: "close this list" },
		];
		const choice = await searchableList(ctx, title, rows);
		if (choice === undefined || choice === backValue) return map;
		if (choice === addValue) {
			const modelId = await selectCanonicalModel(ctx, "Select OpenRouter model");
			if (!modelId) continue;
			const key = modelId.startsWith(`${PROVIDER}/`) ? modelId : `${PROVIDER}/${modelId}`;
			const rowsForKey = await valueRowFactory(key);
			const value = await pickValue(ctx, key, rowsForKey, title);
			if (value === undefined) continue;
			if (value === "") delete map[key];
			else map[key] = value;
			continue;
		}
		const action = await ctx.ui.select(`${choice} (${map[choice]})`, ["Edit", "Remove", "Back"]);
		if (action === undefined || action === "Back") continue;
		if (action === "Remove") {
			delete map[choice];
			continue;
		}
		const rowsForKey = await valueRowFactory(choice);
		const value = await pickValue(ctx, choice, rowsForKey, "Edit value");
		if (value === undefined) continue;
		if (value === "") delete map[choice];
		else map[choice] = value;
	}
}
