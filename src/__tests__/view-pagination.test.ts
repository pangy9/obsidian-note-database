import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type App, TFile } from "obsidian";
import { DataSource } from "../data/DataSource";
import { RowPipeline } from "../data/RowPipeline";
import { buildCalendarMonthModel } from "../data/CalendarTimelineModel";
import { CalendarRenderer } from "../views/CalendarRenderer";
import { renderGroupExpandControls } from "../views/GroupExpandControls";
import { ViewPagination } from "../views/ViewPagination";
import { ListRenderer, type ListRendererActions } from "../views/ListRenderer";
import { ViewStateStore } from "../views/ViewStateStore";
import { SummaryRenderer } from "../views/SummaryRenderer";
import { DatabaseView } from "../views/DatabaseView";
import { EmbeddedDatabaseRenderer } from "../views/EmbeddedDatabaseRenderer";

vi.mock("obsidian", () => ({
  TFile: class {}, TFolder: class {}, Plugin: class {}, FileView: class {},
  Modal: class {}, FuzzySuggestModal: class {}, PluginSettingTab: class {},
  MarkdownRenderChild: class {}, MarkdownView: class {}, Notice: class {},
  Platform: { isMobile: false }, normalizePath: (path: string) => path,
}));

beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("activeDocument", { documentElement: { lang: "en" } });
});
afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const source = new DataSource({} as App);
  const db = source.parseDatabaseConfig({ db_view: true, database: {
    id: "demo", name: "Demo", sourceFolder: "Rows",
    columns: [{ key: "amount", label: "Amount", type: "number" }],
    views: [
      { id: "one", viewType: "table", pageSize: 2, summaryRules: [{ field: "amount", summary: "sum" }] },
      { id: "two", viewType: "list", pageSize: 3, resultLimit: 4 },
    ],
  } })!;
  const view = db.views[0];
  const records = [1, 2, 3, 4, 5].map(amount => ({
    file: Object.assign(new TFile(), { name: amount + ".md", path: "Rows/" + amount + ".md" }),
    frontmatter: { amount },
  }));
  const state = new ViewStateStore().get(0, 0, view);
  const page = new ViewPagination();
  const refresh = vi.fn();
  const begin = (path?: string) => page.begin(view, state, "demo.md", 0, path, refresh);
  const query = () => new RowPipeline().build(records, view, state);
  begin();
  return { source, db, view, state, query, page, refresh, begin };
}

it("keeps the sorted query, totals, and off-page search independent of rendering", () => {
  const h = fixture();
  h.state.sortRules = [{ field: "amount", direction: "desc" }];
  h.begin();
  const all = h.query();
  expect(h.page.take(all).map(row => row.frontmatter.amount)).toEqual([5, 4]);
  const values: string[] = [];
  const top = {
    querySelector: () => null,
    createDiv: () => top,
    createSpan: (options: { text: string }) => { values.push(options.text); return top; },
  };
  new SummaryRenderer().render(top as unknown as HTMLElement, all, h.view);
  expect(values).toEqual(["5", "15"]);
  h.state.searchText = "1.md";
  h.begin();
  expect(h.page.take(h.query()).map(row => row.frontmatter.amount)).toEqual([1]);
  expect(h.page.hasMore).toBe(false);
});

it("summarizes only displayed group rows and skips empty and collapsed groups", () => {
  const h = fixture();
  const rows = h.query();
  const groups = [
    { key: "A", count: 3, rows: rows.slice(0, 3) },
    { key: "B", count: 2, rows: rows.slice(3) },
  ];
  const renderer = new SummaryRenderer();
  const counts: string[] = [];
  const sums: string[] = [];
  const host = {
    querySelectorAll: () => [], setAttribute() {}, setText() {}, toggleClass() {},
    createDiv: () => host, createEl: () => host,
    createSpan(options: { cls: string; text: string }) {
      if (options.cls === "db-list-group-count") counts.push(options.text);
      if (options.cls === "db-group-summary-value") sums.push(options.text);
      return host;
    },
  };
  let collapsed = false;
  const list = new ListRenderer({} as App, {
    page: h.page, isReadOnly: true,
    groupCollapse: { capture() {}, isCollapsed: (_: string, key: string) => collapsed && key === "A" },
    renderGroupSummaries: renderer.renderGroupItems.bind(renderer),
  } as unknown as ListRendererActions);
  Object.assign(list, { renderRow() {} });
  const draw = () => {
    h.begin();
    list.renderGrouped(host as unknown as HTMLElement, h.view, groups, "group");
    return [counts.splice(0), sums.splice(0)];
  };
  expect(draw()).toEqual([["2 / 3", "0 / 2"], ["3"]]);
  h.page.loadMore();
  expect(draw()).toEqual([["3 / 3", "1 / 2"], ["6", "4"]]);
  h.page.loadMore();
  expect(draw()).toEqual([["3 / 3", "2 / 2"], ["6", "9"]]);
  collapsed = true;
  expect(draw()).toEqual([["0 / 3", "2 / 2"], ["9"]]);
  collapsed = false;
  h.view.pageSize = undefined;
  h.view.groupRowLimit = 1;
  expect(draw()).toEqual([["1 / 3", "1 / 2"], ["1", "4"]]);
});

it("loads through the last partial page without saving progress, then resets for a new query", () => {
  const h = fixture();
  const rows = h.query();
  const original = h.source.serializeDatabaseConfig(h.db);
  for (const count of [2, 4, 5]) {
    h.begin();
    expect(h.page.take(rows)).toHaveLength(count);
    expect(h.page.hasMore).toBe(count < 5);
    h.page.loadMore();
  }
  expect(h.refresh).toHaveBeenCalledTimes(2);
  expect(h.source.serializeDatabaseConfig(h.db)).toEqual(original);
  h.state.statusFilter = "open";
  h.begin();
  expect(h.page.take(rows)).toHaveLength(2);
  h.view.pageSize = undefined;
  h.begin();
  expect(h.page.take(rows)).toBe(rows);
  expect(h.page.hasMore).toBe(false);
});

it("isolates two open hosts and resets progress when switching views or changing the batch size", () => {
  const h = fixture();
  const other = new ViewPagination();
  const rows = h.query();
  h.page.take(rows);
  h.page.loadMore();
  h.begin();
  expect(h.page.take(rows)).toHaveLength(4);
  other.begin(h.view, h.state, "demo.md", 0, undefined, h.refresh);
  expect(other.take(rows)).toHaveLength(2);
  h.page.begin({ ...h.view, id: "other" }, h.state, "demo.md", 1, undefined, h.refresh);
  expect(h.page.take(rows)).toHaveLength(2);
  h.begin();
  expect(h.page.take(rows)).toHaveLength(2);
  h.view.pageSize = 1;
  h.begin();
  expect(h.page.take(rows)).toHaveLength(1);
});

it("round trips each size separately, keeps legacy query limits, and ignores invalid sizes", () => {
  const h = fixture();
  const database = h.source.serializeDatabaseConfig(h.db);
  const restored = h.source.parseDatabaseConfig({ db_view: true, database })!;
  expect(restored.views.map(v => v.pageSize)).toEqual([2, 3]);
  expect(restored.views[1].resultLimit).toBe(4);
  h.view.resultLimit = 4;
  expect(h.query()).toHaveLength(4);
  for (const size of [undefined, 0, -1, 1.5, true, "no"]) {
    const raw = { db_view: true, database: { id: "old", name: "Old", views: [{ viewType: "list", pageSize: size }] } };
    expect(h.source.parseDatabaseConfig(raw)!.views[0].pageSize).toBeUndefined();
  }
});

it("never claims a note's own pageSize property during a database save", async () => {
  const h = fixture();
  const fm = { db_view: true, pageSize: "A4", database: h.source.serializeDatabaseConfig(h.db) };
  Object.assign(h.source, {
    writeDefinition: async (_file: TFile, mutate: (fields: typeof fm) => void) => mutate(fm),
  });
  h.view.pageSize = 12;
  await h.source.updateViewDefFile(Object.assign(new TFile(), { path: "demo.md" }), h.db);
  expect(fm.pageSize).toBe("A4");
  expect(h.source.parseDatabaseConfig(fm)!.views[0].pageSize).toBe(12);
  const flat = { db_view: true, name: "Old", viewType: "list", pageSize: 8 };
  expect(h.source.parseDatabaseConfig(flat)!.views[0].pageSize).toBeUndefined();
});

it("counts shared paths once across groups or days and keeps the reveal target reachable", () => {
  const h = fixture();
  const [a, b, c, d] = h.query().map(row => ({ filePath: row.file.path }));
  h.begin(d.filePath);
  expect(h.page.take([a, b])).toEqual([a, b]);
  expect(h.page.take([a, c, d])).toEqual([a, d]);
  expect(h.page.includes(c.filePath)).toBe(false);
  expect(h.page.hasMore).toBe(true);
  h.page.restart();
  expect(h.page.take([c])).toEqual([c]);
  expect(h.page.hasMore).toBe(false);
});

it.each([false, true])("Tab focuses the first unloaded record without creating a file, reveal=%s", async reveal => {
  const h = fixture();
  const all = h.query();
  if (reveal) h.begin(all[4].file.path);
  const rows = h.page.take(all);
  const host = Object.assign(Object.create(DatabaseView.prototype), {
    page: h.page, rows, getConfig: () => h.view, isLastRenderedTableCell: () => true,
    createBlankEntry: vi.fn(), getRenderedTableColumnKeys: () => ["amount"],
    renderCellSelectionClasses: vi.fn(), renderSelectionStatusBar: vi.fn(), scrollCellIntoView: vi.fn(),
  });
  await host.createKeyboardRowAfter({ rowPath: rows[rows.length - 1].file.path, colKey: "amount" });
  expect(host.createBlankEntry).not.toHaveBeenCalled();
  expect(h.refresh).toHaveBeenCalledOnce();
  expect(host.cellSelection.focus).toEqual({ rowPath: all[2].file.path, colKey: "amount" });
});

it("aborts a cross-page paste before any partial or new-file write in either host", async () => {
  const h = fixture();
  const rows = h.page.take(h.query());
  vi.stubGlobal("navigator", { clipboard: { readText: async () => "10\n20" } });
  const selected = [{ rowPath: rows[1].file.path, colKey: "amount" }];
  const editCells = vi.fn();
  const host = {
    page: h.page, rows, config: h.view, cellSelection: {}, dataOperations: { editCells },
    getEmbedTableRowPaths: () => rows.map(row => row.file.path), getEmbedTableColKeys: () => ["amount"],
    getSelectedEmbedCellAddresses: () => selected, getPasteTargetPlan: vi.fn(() => ({ layout: { newRows: 1 } })),
  };
  await Object.assign(Object.create(DatabaseView.prototype), host).pasteCellsFromClipboard();
  await Object.assign(Object.create(EmbeddedDatabaseRenderer.prototype), host).pasteEmbeddedCells();
  expect(host.getPasteTargetPlan).toHaveBeenCalledOnce();
  expect(editCells).not.toHaveBeenCalled();
});

it.each([1, 3])("loads one unseen record per click after revealing index %s", index => {
  const h = fixture();
  const rows = h.query();
  h.view.pageSize = 1;
  h.begin(rows[index].file.path);
  expect(h.page.take(rows)).toEqual([rows[0], rows[index]]);
  for (const expected of [3, 4, 5]) {
    h.page.loadMore();
    h.begin();
    expect(h.page.take(rows)).toHaveLength(expected);
  }
  expect(h.page.hasMore).toBe(false);
});

it("keeps a loaded timeline event reachable across date jumps and resets on calendar navigation", () => {
  const h = fixture();
  const rows = h.query().map(row => ({ filePath: row.file.path }));
  h.view.viewType = "timeline";
  h.begin();
  h.page.take(rows);
  h.page.loadMore();
  h.view.timelineAnchor = "2027-03-01";
  h.view.timelineAnchorTimeMinutes = 480;
  h.begin();
  expect(h.page.take(rows)).toHaveLength(4);
  h.view.viewType = "calendar";
  h.begin();
  h.page.take(rows);
  h.page.loadMore();
  h.view.calendarMonth = "2027-04";
  h.begin();
  expect(h.page.take(rows)).toHaveLength(2);
});

it("cancels pending paste when a refresh replaces the selection in either table", async () => {
  const { view } = fixture();
  vi.stubGlobal("navigator", { clipboard: { readText: async () => "10\n20" } });
  for (const prototype of [DatabaseView.prototype, EmbeddedDatabaseRenderer.prototype]) {
    const plan = vi.fn();
    const host = Object.assign(Object.create(prototype), {
      config: view, cellSelection: {}, getPasteTargetPlan: plan, getEmbedTableRowPaths: plan,
    });
    const paste = prototype === DatabaseView.prototype ? host.pasteCellsFromClipboard() : host.pasteEmbeddedCells();
    host.cellSelection = {};
    await paste;
    expect(plan).not.toHaveBeenCalled();
  }
});

it("excludes off-grid events from day and week pages without dropping them from the month", () => {
  const h = fixture();
  Object.assign(h.view, { viewType: "calendar", calendarStartDateField: "start", calendarStartHour: 8, calendarEndHour: 18, pageSize: 1 });
  h.view.schema.columns.push({ key: "start", label: "Start", type: "datetime" });
  const rows = h.query().slice(0, 2);
  rows[0].frontmatter.start = "2026-12-08T01:00";
  rows[1].frontmatter.start = "2026-12-08T11:00";
  const renderer = Object.assign(Object.create(CalendarRenderer.prototype), { actions: { page: h.page } });
  for (const scale of ["day", "week", "month"] as const) {
    h.view.calendarScale = scale;
    h.begin();
    const { days } = buildCalendarMonthModel(rows, h.view, { year: 2026, monthIndex: 11 });
    renderer.pageDays(days, scale === "month" ? undefined : h.view);
    expect(days.flatMap(day => day.events.map(event => event.filePath))).toEqual([rows[scale === "month" ? 0 : 1].file.path]);
    expect(h.page.hasMore).toBe(scale === "month");
  }
});

it("follows renames and keeps consecutive new rows at the end of the page", () => {
  const h = fixture();
  const rows = h.query();
  for (const index of [2, 3, 4]) {
    h.begin(rows[index].file.path);
    expect(h.page.take(rows.slice(0, index + 1))).toHaveLength(index + 1);
    expect(h.page.hasMore).toBe(false);
  }
  h.view.viewSourceRulesEnabled = true;
  h.begin(rows[4].file.path);
  expect(h.page.take(rows)).toEqual([rows[0], rows[1], rows[4]]);
  rows[4].file.path = "Rows/Renamed.md";
  h.begin();
  expect(h.page.take(rows)).toEqual([rows[0], rows[1], rows[4]]);
});

it("returns the extra group slots on collapse without loading another group", () => {
  const h = fixture();
  h.view.groupRowLimit = 2;
  const rows = h.query();
  const buttons = new Map<string, { onclick?: () => void }>();
  const parent = { createDiv: () => ({
    createEl: (_tag: string, { cls }: { cls: string }) => {
      const button = {};
      buttons.set(cls.split(" ")[1], button);
      return button;
    },
  }) } as unknown as HTMLElement;
  const render = (expanded: boolean) => {
    h.view.expandedGroupRows = expanded ? { group: { A: -1 } } : undefined;
    h.begin();
    const shown = h.page.take(rows.slice(0, expanded ? 4 : 2), { field: "group", key: "A", rows: rows.slice(0, 4) });
    renderGroupExpandControls(parent, h.view, "group", "A", 4, { page: h.page });
    expect(shown).toHaveLength(expanded ? 4 : 2);
    expect(h.page.take([rows[4]])).toEqual([]);
  };
  render(false);
  buttons.get("db-group-expand-all")!.onclick!();
  render(true);
  buttons.get("db-group-collapse")!.onclick!();
  render(false);
});

it("keeps a revealed calendar event when its note is renamed", () => {
  const h = fixture();
  const events = h.query().map(row => ({ filePath: row.file.path, row }));
  h.begin(events[4].filePath);
  h.page.take(events);
  events[4].filePath = events[4].row.file.path = "Rows/Renamed.md";
  h.begin();
  expect(h.page.take(events)).toEqual([events[0], events[1], events[4]]);
});

it("keeps both columns of a shared board subgroup visible on expansion", () => {
  const h = fixture();
  const rows = h.query();
  const left = { field: "owner", key: "Alex", rows: rows.slice(0, 3) };
  const right = { ...left, rows: rows.slice(3) };
  h.page.take(left.rows.slice(0, 1), left);
  h.page.take(right.rows.slice(0, 1), right);
  h.page.adjustGroupLimit("owner", "Alex", Infinity);
  h.begin();
  expect(h.page.take(left.rows, left)).toEqual(left.rows);
  expect(h.page.take(right.rows, right)).toEqual(right.rows);
});

it("does not subtract a record still present in another group", () => {
  const h = fixture();
  const rows = h.query();
  const a = { field: "tag", key: "A", rows: rows.slice(0, 2) };
  const b = { field: "tag", key: "B", rows: rows.slice(1, 2) };
  const c = { field: "tag", key: "C", rows: rows.slice(2) };
  h.view.pageSize = 3;
  h.begin();
  for (const group of [a, b, c]) h.page.take(group.rows, group);
  h.page.adjustGroupLimit("tag", "A", 1);
  h.begin();
  h.page.take(a.rows.slice(0, 1), a);
  h.page.take(b.rows, b);
  expect(h.page.take(c.rows, c)).toEqual([rows[2]]);
});

it("drops hidden group selections without imposing a page size or losing visible duplicates", () => {
  const h = fixture();
  h.view.pageSize = undefined;
  h.state.groupByField = "status";
  const rows = h.query();
  h.page.begin(h.view, h.state, "demo.md", 0, undefined, h.refresh, true);
  h.page.take(rows.slice(0, 1));
  h.page.take([]);
  h.page.take(rows.slice(0, 2));
  expect(rows.map(row => h.page.canSelect(row.file.path))).toEqual([true, true, false, false, false]);
  expect(h.page.hasMore).toBe(false);
  h.begin();
  expect(h.page.canSelect(rows[4].file.path)).toBe(true);
});
