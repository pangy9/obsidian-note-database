import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { parse, stringify } from "yaml";
import { executeDataSteps } from "../data/EmbeddedDataHistory";
import { DatabaseFileDashboardView } from "../views/DatabaseFileView";
import { DataSource } from "../data/DataSource";
import NoteDatabasePlugin from "../main";

vi.mock("obsidian", async () => ({
  TFile: class {}, TFolder: class {}, Plugin: class {}, FileView: class {},
  Modal: class {}, FuzzySuggestModal: class {}, PluginSettingTab: class {},
  MarkdownRenderChild: class {}, MarkdownView: class {}, Notice: class {},
  Platform: { isMobile: false }, parseYaml: (await import("yaml")).parse, stringifyYaml: (await import("yaml")).stringify,
  normalizePath: (path: string) => path, getAllTags: () => [],
}));

const definition = `---
db_view: true
database:
  id: todo
  name: 每日必做
  description: |-
    FOR:
      DAY: 每日必做
    CHECK: 每周
  sourceFolder: database/ToDo
  views:
    - id: view
      viewType: table
---
`;
const md = (path: string) => Object.assign(new TFile(), {
  name: path, path, extension: "md", stat: { mtime: 1, size: 128, ctime: 1 },
});
function setup(content = definition, cached = false) {
  const target = md("TodoList.md");
  const other = md("Other.md");
  const files = [other, target];
  const cache = new Map<TFile, Record<string, unknown>>([
    [other, { db_view: true, database: { id: "other", name: "Other" } }],
  ]);
  if (cached) cache.set(target, parse(definition.slice(4, -4)));
  const disk = { content };
  const read = vi.fn(async () => disk.content);
  const write = vi.fn();
  const events = new Map<string, (file: TFile, oldPath?: string) => void>();
  const on = (event: string, listener: (file: TFile) => void) => { events.set(event, listener); };
  const lookup = (path: string) => files.find(f => f.path === path);
  let badge = false;
  const self = { getAttribute: () => target.path, createDiv: () => { badge = true; } };
  const item = { querySelector: (s: string) => s.includes("data-path") ? self : badge ? { remove: () => { badge = false; } } : null };
  const explorer = { view: { containerEl: { querySelectorAll: () => [item] } } };
  const app = {
    metadataCache: { on, getFileCache: (file: TFile) => ({ frontmatter: cache.get(file) }) },
    vault: { on, adapter: { read }, read, cachedRead: read, getMarkdownFiles: () => files, getAbstractFileByPath: lookup, getFileByPath: lookup },
    fileManager: { processFrontMatter: write },
    workspace: { getLeavesOfType: (type: string) => type === "file-explorer" ? [explorer] : [] },
  } as unknown as App;
  const source = new DataSource(app);
  source.startListening(() => {});
  const plugin = Object.assign(Object.create(NoteDatabasePlugin.prototype), { app, dataSource: source });
  const open = () => plugin.isDatabaseViewFile(target) as Promise<boolean>;
  const marked = () => { plugin.markDatabaseFilesInExplorer(); return badge; };
  const list = () => source.getViewDefFiles().map(entry => entry.config.id);
  const emit = (name: string, file = target, oldPath?: string) => events.get(name)!(file, oldPath);
  return { source, target, other, files, cache, disk, read, write, emit, open, marked, list, plugin, app };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("moment", () => ({ format: () => "2026-12-18" }));
  vi.stubGlobal("activeDocument", { documentElement: { lang: "zh-CN" } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each([
  ["LF", definition, false],
  ["CRLF", definition.replace(/\n/g, "\r\n"), false],
  ["CRLF with cache", definition.replace(/\n/g, "\r\n"), true],
  ["trailing spaces", definition.trimEnd() + " \t\n", false],
  ["BOM, no final newline", "\uFEFF" + definition.trimEnd(), false],
] as const)("opens, marks and lists the same database for %s", async (_, content, cached) => {
  const h = setup(content, cached);
  h.list();
  const opened = await h.open();
  const reads = h.read.mock.calls.length;
  expect([opened, h.marked(), h.list()]).toEqual([true, true, ["other", "todo"]]);
  expect(h.source.getViewDefFiles()[1].config.description).toBe("FOR:\n  DAY: 每日必做\nCHECK: 每周");
  expect(h.read).toHaveBeenCalledTimes(reads);
  expect(h.write).not.toHaveBeenCalled();
});

it("coalesces opens, ignores late empty metadata and never scans the vault for a badge", async () => {
  const h = setup();
  const scan = vi.spyOn(h.app.vault, "getMarkdownFiles");
  await Promise.all([h.open(), h.open(), h.open()]);
  for (let i = 0; i < 10; i++) expect(h.marked()).toBe(true);
  expect(scan).not.toHaveBeenCalled();
  expect(h.list()).toEqual(["other", "todo"]);
  h.cache.delete(h.target);
  h.emit("changed");
  await vi.runAllTimersAsync();
  expect(h.marked()).toBe(true);
  expect(h.list()).toEqual(["other", "todo"]);
  expect(h.read).toHaveBeenCalledTimes(1);
  expect(h.read).toHaveBeenCalledWith(h.target.path);
  expect(h.write).not.toHaveBeenCalled();
});

it.each([
  "a normal note\n---\ndb_view: true\n---",
  "---\naliases: []\n---\n\n```yaml\ndb_view: true\n```",
  "---\naliases: [\n---\ndb_view: true",
  "---\ndescription: |\n  db_view: true\n---",
  "---\noptions:\n  db_view: true\n---",
  "---\ndb_view: false\n---",
])("does not promote an ordinary note or broadcast a probe for %s", async content => {
  const h = setup(content);
  const changed = vi.fn();
  h.source.onDataChanged(changed);
  expect(await h.open()).toBe(false);
  await vi.runAllTimersAsync();
  expect(changed).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
  expect(h.marked()).toBe(false);
  expect(h.list()).toEqual(["other"]);
});

it.each([
  ["unterminated", definition.slice(0, -4)],
  ["yaml", "---\ndb_view: true\ndatabase: [oops\n---"],
  ["marker", definition.replace("true", '"true"')],
  ...["[]", "null", "oops", "{}", "{ views: [] }", "{ views: [null] }", "{ columns: bad }", "{ views: [42] }"]
    .map(db => ["config", "---\ndb_view: true\ndatabase: " + db + "\n---"]),
])("retries an invalid %s file three times, blocks writes and permits manual recovery", async (reason, content) => {
  const h = setup(content);
  const events: string[] = [];
  h.source.onDataChanged(() => events.push(h.source.getDatabaseFileState(h.target).kind));
  await h.open();
  expect(h.source.getDatabaseFileState(h.target)).toMatchObject({ kind: "checking", reason });
  await vi.runAllTimersAsync();
  expect(h.source.getDatabaseFileState(h.target)).toMatchObject({ kind: "blocked", reason });
  if (reason === "yaml") expect(h.source.getDatabaseFileState(h.target)).toHaveProperty("line", expect.any(Number));
  expect(h.list()).toEqual(["other"]);
  expect(h.marked()).toBe(false);
  await h.open();
  await vi.runAllTimersAsync();
  expect(events).toEqual(["checking", "blocked"]);
  expect(h.read).toHaveBeenCalledTimes(4);
  expect(h.write).not.toHaveBeenCalled();
  expect(h.disk.content).toBe(content);
  h.disk.content = definition;
  await h.source.verifyDatabaseFile(h.target, true);
  expect(h.marked()).toBe(true);
  expect(h.list()).toEqual(["other", "todo"]);
  expect(h.read).toHaveBeenCalledTimes(5);
});

it("retains the legacy flat view and does not delete its only name", async () => {
  const h = setup("---\r\ndb_view: true\r\nname: 旧库\r\nsourceFolder: 任务\r\nviewType: list\r\n---");
  await h.open();
  expect(h.source.getViewDefFiles()[1].config).toMatchObject({ name: "旧库", views: [{ viewType: "list" }] });
  await vi.runAllTimersAsync();
  expect(h.write).not.toHaveBeenCalled();
});

it("keeps the other database usable, invalidates old work and recovers after a partial sync", async () => {
  const h = setup();
  await h.open();
  const guard = h.source.definitionWriteGuard(h.target.path);
  const otherGuard = h.source.definitionWriteGuard(h.other.path);
  const config = h.source.getViewDefFiles()[1].config;
  h.disk.content = definition.slice(0, -4);
  h.emit("modify");
  expect(guard()).toBe(false);
  expect(otherGuard()).toBe(true);
  await vi.advanceTimersByTimeAsync(120);
  expect(h.marked()).toBe(false);
  expect(h.list()).toEqual(["other"]);
  await expect(h.source.updateViewDefFile(h.target, config)).rejects.toThrow("invalidated");
  await expect(h.source.patchViewDefConfig(h.target.path, {}, {}, config)).rejects.toThrow("invalidated");
  expect(h.write).not.toHaveBeenCalled();
  h.disk.content = definition;
  await vi.advanceTimersByTimeAsync(500);
  expect(h.marked()).toBe(true);
  expect(guard()).toBe(false);
  expect(h.source.definitionWriteGuard(h.target.path)()).toBe(true);
  const fm = parse(definition.slice(4, -4));
  h.write.mockImplementation(async (_file, mutate) => mutate(fm));
  await h.source.updateViewDefFile(h.target, { ...config, name: "已恢复" });
  expect(fm.database.name).toEqual("已恢复");
});

it("checks the real header at commit time even when the metadata was valid", async () => {
  const h = setup(definition, true);
  const damaged = { db_view: true, database: "partial" };
  h.write.mockImplementation(async (_file, mutate) => mutate(damaged));
  await expect(h.source.updateViewDefFile(h.target, h.source.getViewDefFiles()[1].config)).rejects.toThrow("invalidated");
  expect(damaged).toEqual({ db_view: true, database: "partial" });
});

it("checks an editor's database again inside the record mutator", async () => {
  const h = setup();
  await h.open();
  const record = md("record.md");
  h.files.push(record);
  const fm = { task: "before" };
  h.source.registerViewWriteScope("editor", () => h.target.path);
  h.write.mockImplementation(async (_file, mutate) => {
    h.emit("modify");
    mutate(fm);
  });
  await expect(h.source.updateFrontmatter(record, { task: "after" }, { sourceInstanceId: "editor" })).rejects.toThrow("invalidated");
  expect(fm.task).toBe("before");
});

it("drops a previously valid definition when the user disables it explicitly", async () => {
  const h = setup(definition, true);
  await h.open();
  h.disk.content = definition.replace("true", "false");
  h.emit("modify");
  await vi.runAllTimersAsync();
  expect(await h.open()).toBe(false);
  expect(h.marked()).toBe(false);
  expect(h.list()).toEqual(["other"]);
  expect(h.write).not.toHaveBeenCalled();
});

it.each(["rename", "replace", "unload"])("discards an in-flight read on %s", async operation => {
  const h = setup();
  h.read.mockImplementationOnce(async () => {
    if (operation === "unload") h.source.destroy();
    if (operation === "replace") {
      h.files.pop();
      h.emit("delete");
      h.files.push(md(h.target.path));
    }
    if (operation === "rename") {
      const old = h.target.path;
      h.target.path = "Renamed.md";
      h.emit("rename", h.target, old);
    }
    return definition;
  });
  expect(await h.open()).toBe(false);
  expect(h.marked()).toBe(false);
  expect(h.write).not.toHaveBeenCalled();
});

it("propagates header errors from the snapshot reader and keeps ordinary files empty", async () => {
  const h = setup(definition.slice(0, -4));
  await expect(h.source.readFrontmatterKeySnapshots(h.target.path, ["db_view"])).rejects.toThrow("unterminated");
  h.disk.content = "plain";
  expect(await h.source.readFrontmatterKeySnapshots(h.target.path, ["db_view"])).toEqual({ db_view: { exists: false } });
});

it("does not promote a late read after the leaf has moved on", async () => {
  const h = setup();
  const leaf = { view: { file: h.target, getViewType: () => "markdown" }, setViewState: vi.fn() };
  Object.assign(h.plugin, { currentWorkspaceLeaf: leaf, markdownDatabaseFileBypass: new WeakMap(), databaseOpenRequest: 1 });
  h.read.mockImplementationOnce(async () => { leaf.view.file = h.other; return definition; });
  await h.plugin.openDatabaseFileViewIfNeeded(h.target, leaf);
  expect(leaf.setViewState).not.toHaveBeenCalled();
});

it("stops a migration if the file becomes invalid before the queued task runs", async () => {
  const h = setup();
  h.cache.set(h.target, { db_view: true, database: { name: "old", sourceFolder: "tasks" } });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    h.list();
    h.disk.content = definition.slice(0, -4);
    h.emit("modify");
    await vi.runAllTimersAsync();
    expect(h.write).not.toHaveBeenCalled();
    expect(h.source.getDatabaseFileState(h.target).kind).toBe("blocked");
  } finally {
    warning.mockRestore();
  }
});

it("does not switch a restored file view to the first or adjacent database", async () => {
  const h = setup();
  const view = fileView(h);
  expect(view.openViewReference(h.target.path)).toBe(false);
  expect(view.getCurrentEntry()).toBeUndefined();
  await h.open();
  expect(view.openViewReference(h.target.path)).toBe(true);
  expect(view.currentDbIndex).toBe(1);
  expect(view.getCurrentEntry().config.id).toBe("todo");
  expect(view.openViewReference(h.other.path)).toBe(false);
  h.emit("modify");
  view.rebuildViewEntries();
  expect(view.hasActiveDatabase()).toBe(false);
  expect(view.getConfig()).toBeUndefined();
  await vi.runAllTimersAsync();
  view.rebuildViewEntries();
  expect(view.getCurrentEntry().config.id).toBe("todo");
});

it.each([false, true])("drops stale embedded overrides before the normal row debounce, read-only=%s", async readOnly => {
  const { EmbeddedDatabaseRenderer } = await import("../views/EmbeddedDatabaseRenderer");
  const h = setup();
  await h.open();
  const entry = { sourcePath: h.target.path, config: h.source.getViewDefFiles()[1].config };
  const embed = Object.assign(Object.create(EmbeddedDatabaseRenderer.prototype), {
    app: h.app, dataSource: h.source, currentSourcePath: h.target.path, currentDbConfig: entry.config,
    persistMode: "codeblock", embeddedReadOnly: readOnly, config: entry.config.views[0],
    pendingDatabaseOverride: entry, formRenderer: { destroy: vi.fn() }, hardRefreshFromSource: vi.fn(),
    databaseEntries: () => h.source.getViewDefFiles().map(({ file, config }) => ({ sourcePath: file.path, config })),
  });
  expect(embed.isEmbedReadOnly()).toBe(readOnly);
  h.emit("modify");
  expect(embed.isEmbedReadOnly()).toBe(true);
  embed.handleDataChanged({ changes: [{ kind: "changed", path: h.target.path, origin: "external" }] });
  expect(embed.pendingDatabaseOverride).toBeUndefined();
  expect(embed.hardRefreshFromSource).toHaveBeenCalledOnce();
  expect(embed.resolveDatabaseEntry({ dbId: "todo" })).toBeUndefined();
  expect(embed.resolveDatabaseEntry({ dbPath: h.target.path })).toBeUndefined();
  await vi.runAllTimersAsync();
  expect(embed.resolveDatabaseEntry({ dbId: "todo" }).sourcePath).toBe(h.target.path);
  expect(embed.resolveDatabaseEntry({ dbPath: h.target.path }).config.id).toBe("todo");
  expect(embed.isEmbedReadOnly()).toBe(readOnly);
});

it("invalidates an in-progress automatic formula write inside the record callback", async () => {
  const { DatabaseComputedSyncService } = await import("../data/DatabaseComputedSyncService");
  const h = setup();
  const record = md("database/ToDo/record.md");
  h.files.push(record);
  h.cache.set(record, { amount: 5 });
  h.cache.set(h.target, { db_view: true, database: {
    name: "tasks", id: "todo", sourceFolder: "database/ToDo", computedSyncMode: "automatic",
    columns: [{ key: "amount", type: "number" }, { key: "scaled", type: "computed", computedKey: "scaled" }],
    computedFields: [{ key: "scaled", type: "number", label: "scaled", expression: "amount * 2" }],
  } });
  const fields = { amount: 5 };
  h.write.mockImplementation(async (_file, mutate) => {
    h.emit("modify");
    mutate(fields);
  });
  const sync = new DatabaseComputedSyncService(h.app, h.source);
  try {
    await (sync as unknown as { syncDatabase(path: string, active: () => boolean): Promise<void> }).syncDatabase(h.target.path, () => true);
    expect(h.write).toHaveBeenCalledOnce();
    expect(fields).toEqual({ amount: 5 });
  } finally {
    sync.destroy();
  }
});

it("retries a failed read of a known database and recovers from the next disk event", async () => {
  const h = setup(definition, true);
  h.read.mockRejectedValue(new Error("unavailable"));
  await h.open();
  await vi.runAllTimersAsync();
  expect(h.source.getDatabaseFileState(h.target)).toMatchObject({ kind: "blocked", reason: "read" });
  expect(h.read).toHaveBeenCalledTimes(4);
  h.read.mockResolvedValue(definition);
  h.emit("modify");
  await vi.runAllTimersAsync();
  expect(h.marked()).toBe(true);
});

function fileView(h: ReturnType<typeof setup>) {
  return Object.assign(Object.create(DatabaseFileDashboardView.prototype), {
    app: h.app, file: h.target, dataSource: h.source, boundDatabasePath: h.target.path,
    currentDbIndex: -1, currentViewIndex: 0, viewEntries: [], configSnapshots: new Map(),
    databaseFileOrder: [h.other.path, h.target.path], instanceId: "view",
    clearViewStateCache: vi.fn(), syncConfigBoundPopovers: vi.fn(), refresh: vi.fn(),
    rerenderToolbar: vi.fn(), syncLeafFileState: vi.fn(), refreshAfterSave: vi.fn(),
    historyStack: [], redoStack: [], cancelPendingCellCut: vi.fn(), suppressDataReload: vi.fn(),
  });
}

it("retains the view ID across retry and a definition file rename", async () => {
  const h = setup(definition.replace("\n---\n", "\n    - id: cal\n      viewType: calendar\n---\n"));
  const view = fileView(h);
  await h.open();
  view.openViewReference(h.target.path, "cal");
  h.emit("modify");
  view.rebuildViewEntries();
  await view.retryDefinition();
  expect(view.getConfig().id).toBe("cal");
  const old = h.target.path;
  h.target.path = "Renamed.md";
  h.emit("rename", h.target, old);
  await view.onRename(h.target);
  expect(view.getConfig().id).toBe("cal");
});

it("returns a background tab to Markdown without opening a source editor", async () => {
  const h = setup(definition, true);
  const view = fileView(h);
  await h.open();
  h.disk.content = definition.replace("true", "false");
  h.emit("modify");
  await vi.runAllTimersAsync();
  view.leaf = { view, setViewState: vi.fn() };
  view.openMarkdown = vi.fn();
  view.contentEl = { createDiv: () => ({}) };
  view.renderEmptyDashboard();
  expect(view.openMarkdown).not.toHaveBeenCalled();
  expect(view.leaf.setViewState).toHaveBeenCalledWith({
    type: "markdown", state: { file: h.target.path }, active: false,
  });
});

it.each([false, true])("distinguishes a layout echo from later navigation, moved=%s", async moved => {
  const h = setup(definition, true);
  const leaf = { view: { file: h.other, getViewType: () => "markdown" }, setViewState: vi.fn() };
  Object.assign(h.plugin, { settings: {}, currentWorkspaceLeaf: null, databaseOpenRequest: 0,
    pendingDatabaseFileOpen: null, markDatabaseFileTabs: vi.fn() });
  Object.assign(h.app.workspace, { getMostRecentLeaf: () => leaf, revealLeaf: vi.fn() });
  h.read.mockImplementationOnce(async () => {
    if (moved) leaf.view.file = md("ordinary.md");
    h.plugin.scheduleDatabaseFileViewOpen(leaf.view.file, leaf);
    return definition;
  });
  await h.plugin.openDatabaseFileView(h.target);
  if (moved) expect(leaf.setViewState).not.toHaveBeenCalled();
  else expect(leaf.setViewState).toHaveBeenCalledWith(expect.objectContaining({ state: { file: h.target.path } }));
});

it("processes row changes batched with a definition echo", async () => {
  const h = setup(definition, true);
  const view = fileView(h);
  const file = md("row.md");
  h.files.push(file);
  const mark = vi.fn();
  Object.assign(view, {
    relationTargetPaths: new Set(), relationTargetDatabasePaths: new Set(), relationReferencedPaths: new Set(),
    relationTargetDatabases: [], relationMissingRefs: [], refreshCoordinator: { mark }, rows: [{ file }],
    rebuildViewEntries: () => false, viewEntries: [{ sourcePath: h.target.path, config: { views: [{ id: "v" }] } }],
    currentDbIndex: 0,
  });
  view.handleDataChangeBatch({ changes: [
    { kind: "changed", origin: "external", path: file.path },
    { kind: "changed", origin: "external", path: h.target.path, definitionChanged: true },
  ] });
  expect(mark).toHaveBeenCalledOnce();
});

it("binds undo to the source file and database while allowing a rename", async () => {
  const h = setup(definition, true);
  const view = fileView(h);
  const file = md("row.md");
  h.files.push(file);
  const fields = { amount: 5 };
  h.write.mockImplementation(async (_, fn) => fn(fields));
  await h.open();
  view.openViewReference(h.target.path);
  view.pushHistory({ type: "button", label: "edit", path: file.path, file,
    before: { amount: { exists: true, value: 2 } }, after: { amount: { exists: true, value: 5 } } });
  h.emit("modify");
  await view.undoLastEdit();
  expect(h.write).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  const old = h.target.path;
  h.target.path = "Renamed.md";
  h.emit("rename", h.target, old);
  await view.onRename(h.target);
  await view.undoLastEdit();
  expect(fields.amount).toBe(2);
  h.disk.content = definition.replace("id: todo", "id: new");
  await h.source.verifyDatabaseFile(h.target, true);
  await view.redoLastEdit();
  expect(fields.amount).toBe(2);
});

it.each(["checking", "replaced", "edited"])("compensates only unchanged rows on failure (%s)", async mode => {
  const h = setup(definition, true);
  const view = fileView(h);
  const rows = [md("one.md"), md("two.md")];
  h.files.push(...rows);
  const first = { amount: 5 };
  const replacement = { amount: 90 };
  await h.open();
  view.openViewReference(h.target.path);
  h.source.registerViewWriteScope("view", () => view.getCurrentEntry()?.sourcePath);
  h.write.mockImplementation(async (file, fn) => {
    if (file === rows[0]) return fn(first);
    if (file !== rows[1]) return fn(replacement);
    if (mode === "replaced") h.files[h.files.indexOf(rows[0])] = md(rows[0].path);
    if (mode === "edited") first.amount = 42;
    if (mode === "checking") {
      h.emit("modify");
      return fn({ amount: 5 });
    }
    throw new Error("second write failed");
  });
  const changes = rows.map(file => ({ file, path: file.path, key: "amount", oldExists: true, oldValue: 5, newValue: 10 }));
  await expect(view.commitAtomicCellChanges(changes, "bulk")).rejects.toThrow();
  expect(replacement.amount).toBe(90);
  expect(first.amount).toBe(mode === "checking" ? 5 : mode === "edited" ? 42 : 10);
  expect(view.historyStack).toHaveLength(0);
});

it("allows transaction compensation when the source definition is suspended", async () => {
  const h = setup(definition, true);
  const row = md("row.md");
  h.files.push(row);
  h.source.registerViewWriteScope("view", () => h.target.path);
  const before = "---\na: 1\n---", after = "---\na: 2\n---";
  let actual = before;
  h.app.vault.process = async (_, mutate) => actual = mutate(actual);
  await expect(executeDataSteps([
    { description: row.path, apply: async (direction, compensating) => {
      const forward = direction === "forward";
      await h.source.patchNoteContent(row.path, forward ? before : after, forward ? after : before, row, {
        sourceInstanceId: "view", assertWritable: () => {
          if (!compensating && !h.files.includes(h.target)) throw new Error("changed");
        },
      });
    } },
    { description: "fail", apply: async () => { h.emit("modify"); throw new Error("failed"); } },
  ], "forward")).rejects.toMatchObject({ compensationErrors: [] });
  expect(actual).toBe(before);
});

it.each(["early", "late", "empty", "old"])("tolerates %s metadata during CAS rollback", async timing => {
  const h = setup(definition, true);
  await h.open();
  const disk = parse(definition.slice(4, -4));
  const before = disk.database, after = { ...before, name: "new" };
  const echo = () => {
    h.target.stat.mtime++;
    if (timing === "empty") h.cache.delete(h.target);
    else if (timing !== "old") h.cache.set(h.target, structuredClone(disk));
    h.emit("modify");
    h.emit("changed");
  };
  h.write.mockImplementation(async (_, fn) => {
    fn(disk);
    if (timing === "early") echo();
  });
  await h.source.patchViewDefConfig(h.target.path, before, after, h.source.parseDatabaseConfig({ ...disk, database: after })!);
  if (timing !== "early") echo();
  await h.source.patchViewDefConfig(h.target.path, after, before);
  expect(disk.database).toEqual(before);
});

it("checks disk on conflicting metadata and does not give old metadata a new stamp", async () => {
  const h = setup(definition, true);
  await h.open();
  const guard = h.source.definitionWriteGuard(h.target.path);
  h.target.stat.mtime++;
  h.disk.content = definition.replace("id: todo", "id: first");
  h.emit("changed");
  await vi.runAllTimersAsync();
  expect(h.list()).toEqual(["other", "first"]);
  expect(guard()).toBe(false);
  h.disk.content = definition.replace("id: todo", "id: second");
  h.cache.set(h.target, parse(h.disk.content.slice(4, -4)));
  h.emit("changed");
  await vi.runAllTimersAsync();
  expect(h.list()).toEqual(["other", "second"]);
});

it("keeps the exact submitted snapshot across queued saves with unrelated YAML fields", async () => {
  const h = setup(definition.replace("db_view: true", "db_view: true\ntags: [todo]"));
  await h.open();
  const disk = parse(h.disk.content.slice(4, -4));
  const view = fileView(h);
  view.openViewReference(h.target.path);
  const db = view.getActiveDb();
  db.name = "A";
  h.write.mockImplementation(async (_, fn) => {
    fn(disk);
    h.disk.content = "---\n" + stringify(disk) + "---\n";
    h.target.stat.mtime++;
    h.emit("modify");
    db.name = "B";
  });
  await view.saveCurrentViewConfig();
  expect([disk.database.name, h.source.getViewDefFiles()[1].config.name]).toEqual(["A", "A"]);
  const check = h.source.verifyDatabaseFile(h.target, true);
  await view.saveCurrentViewConfig();
  await check;
  expect([disk.database.name, view.historyStack[0].before.name, view.historyStack.length]).toEqual(["B", "A", 2]);
});

it("ends the bounded retry after a failed bulk refresh", async () => {
  const h = setup(definition, true);
  await h.open();
  h.disk.content = definition.slice(0, -4);
  const result = await h.source.reconcilePathsFromDisk([h.target.path]);
  await vi.runAllTimersAsync();
  expect(result.failed).toContain(h.target.path);
  expect(h.source.getDatabaseFileState(h.target).kind).toBe("blocked");
});

it("accepts a legacy layout with a nested ID but rejects an empty database container", () => {
  const h = setup();
  const legacy = { db_view: true, name: "legacy", sourceFolder: "Tasks", viewType: "list" };
  expect(h.source.parseDatabaseConfig({ ...legacy, database: { id: "db" } })?.views[0].viewType).toBe("list");
  expect(h.source.parseDatabaseConfig({ db_view: true, name: "title", database: {} })).toBeNull();
});

it.each(["missing", "duplicate"])("preserves the first assigned ID across migrations (%s)", async mode => {
  const h = setup();
  const disk = parse(definition.slice(4, -4));
  disk.name = disk.database.name;
  if (mode === "missing") delete disk.database.id;
  else {
    disk.database.id = 42;
    h.target.stat.ctime = 2;
    h.cache.set(h.other, { db_view: true, database: { id: 42, name: "Other" } });
  }
  h.cache.set(h.target, structuredClone(disk));
  h.write.mockImplementation(async (_, fn) => fn(disk));
  const first = h.source.getViewDefFiles()[1].config;
  const second = h.source.getViewDefFiles()[1].config;
  await vi.runAllTimersAsync();
  expect([second.id, disk.database.id]).toEqual([first.id, first.id]);
  await h.source.updateViewDefFile(h.target, { ...first, name: "edit" });
  expect(disk.database.name).toBe("edit");
});

it.each(["debounced", "immediate"])("waits for a %s edit before selecting what to undo", async timing => {
  const h = setup(definition, true);
  const view = fileView(h);
  Object.assign(view, {
    configSaveTimer: null, viewStateStore: { clear: vi.fn() }, renderViewConfigPanel: vi.fn(),
    toolbarRenderer: { closePopovers: vi.fn() }, chartToolbarRenderer: { closePopover: vi.fn() },
    calendarToolbarRenderer: { closePopover: vi.fn() },
  });
  await h.open();
  view.openViewReference(h.target.path);
  const disk = parse(definition.slice(4, -4));
  h.write.mockImplementation(async (_, fn) => fn(disk));
  view.getActiveDb().name = "first";
  await view.saveCurrentViewConfig();
  if (timing === "debounced") view.setGroupRowLimit(123);
  else view.renameView(0, "second");
  await view.undoLastEdit();
  await vi.advanceTimersByTimeAsync(350);
  expect(disk.database.name).toBe("first");
  expect(view.redoStack).toHaveLength(1);
  await view.redoLastEdit();
  const restored = disk.database.views[0];
  expect(timing === "debounced" ? restored.groupRowLimit : restored.name).toBe(timing === "debounced" ? 123 : "second");
});

it("rebinds later edits only when redo recreates a file, even if the dashboard switches databases", async () => {
  const h = setup(definition, true);
  const view = fileView(h);
  const file = md("row.md");
  h.files.push(file);
  const row = { amount: 1 };
  h.write.mockImplementation(async (_, fn) => fn(row));
  Object.assign(view, { boundDatabasePath: undefined, pendingNewRecords: new Map(), clearCellSelection: vi.fn() });
  h.app.vault.cachedRead = async () => "---\n" + stringify(row) + "---\n";
  h.app.fileManager.trashFile = async target => {
    h.files.splice(h.files.indexOf(target as TFile), 1);
    h.emit("delete", file);
  };
  h.app.vault.create = async path => {
    const created = md(path);
    h.files.push(created);
    h.emit("create", created);
    view.currentDbIndex = 0;
    return created;
  };
  await h.open();
  view.openViewReference(h.target.path);
  view.pushHistory({ type: "created", label: "create", file: { path: file.path, file } });
  await view.commitAtomicCellChanges([{ file, path: file.path, key: "amount", oldExists: true, oldValue: 1, newValue: 2 }], "edit");
  await view.undoLastEdit();
  await view.undoLastEdit();
  expect(h.files).not.toContain(file);
  expect(row.amount).toBe(1);
  await view.redoLastEdit();
  view.openViewReference(h.target.path);
  await view.redoLastEdit();
  expect(row.amount).toBe(2);
  expect(view.redoStack).toHaveLength(0);
});

it.each(["body", "modified", "replaced"])("checks the committed file and payload on config compensation (%s)", async mode => {
  const { DataSourceTransactionWriter } = await import("../data/DataSourceTransactionWriter");
  const h = setup(definition, true);
  await h.open();
  const disk = parse(definition.slice(4, -4));
  const before = disk.database, after = { ...before, name: "new" };
  h.write.mockImplementation(async (_, fn) => fn(disk));
  const writer = new DataSourceTransactionWriter(h.source);
  await writer.patchConfig(h.target.path, before, after);
  h.emit("modify");
  if (mode === "modified") disk.database.name = "external";
  if (mode === "replaced") {
    h.files[h.files.indexOf(h.target)] = md(h.target.path);
    h.emit("delete");
  }
  const rollback = writer.forCompensation().patchConfig(h.target.path, after, before);
  if (mode === "body") await rollback;
  else await expect(rollback).rejects.toThrow();
  expect(disk.database.name).toBe(mode === "body" ? before.name : mode === "modified" ? "external" : "new");
});

it("keeps unchanged indexed opens silent, then skips cold or malformed definitions during formula sync", async () => {
  const { DatabaseComputedSyncService } = await import("../data/DatabaseComputedSyncService");
  const h = setup(definition, true);
  const cold = md("cold.md"), broken = md("broken.md"), row = md("row.md");
  h.files.push(cold, broken, row);
  h.cache.set(h.other, { db_view: true, database: {
    id: "other", name: "Other", computedSyncMode: "automatic",
    columns: [{ key: "amount", type: "number" }, { key: "scaled", type: "computed", computedKey: "scaled" }],
    computedFields: [{ key: "scaled", type: "number", label: "scaled", expression: "amount * 2" }],
  } });
  h.cache.set(broken, { db_view: "true", amount: 5 });
  const fields = { amount: 7 };
  h.cache.set(row, { ...fields });
  const hidden = { db_view: true, database: { id: "cold", name: "Cold" } };
  h.app.vault.adapter.read = async path => path === cold.path ? "---\n" + stringify(hidden) + "---\n" : definition;
  h.write.mockImplementation(async (file, fn) => fn(file === row ? fields : hidden));
  const sync = new DatabaseComputedSyncService(h.app, h.source);
  const changed = vi.fn();
  h.source.onDataChanged(changed);
  try {
    await h.open();
    await vi.advanceTimersByTimeAsync(6000);
    expect(changed).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    sync.requestAll();
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.write.mock.calls.map(([file]) => file.path)).toEqual([cold.path, row.path]);
    expect(hidden).not.toHaveProperty("scaled");
    expect(fields).toHaveProperty("scaled", 14);
  } finally {
    sync.destroy();
  }
});

it("reports a failed in-flight save once and leaves the previous history intact", async () => {
  const h = setup(definition, true);
  const view = fileView(h);
  await h.open();
  view.openViewReference(h.target.path);
  const disk = parse(definition.slice(4, -4));
  h.write.mockImplementationOnce(async (_, fn) => fn(disk)).mockRejectedValue(new Error("read-only"));
  view.reportConfigSaveFailure = vi.fn();
  view.getActiveDb().name = "saved";
  await view.saveCurrentViewConfig();
  view.renameView(0, "failed");
  await view.undoLastEdit();
  await vi.advanceTimersByTimeAsync(350);
  expect(view.reportConfigSaveFailure).toHaveBeenCalledTimes(1);
  expect([disk.database.name, view.historyStack.length, view.redoStack.length]).toEqual(["saved", 1, 0]);
});

it("reports a changed source when replaying an old embed without leaking UI placeholders", async () => {
  const { EmbeddedDataOperations } = await import("../views/EmbeddedDataOperations");
  const { t } = await import("../i18n");
  const h = setup(definition, true);
  await h.open();
  const operations = new EmbeddedDataOperations(h.app, h.source, "embed",
    () => ({ path: h.target.path, dbId: "todo", viewId: "view" }), () => true, vi.fn());
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    h.disk.content = definition.replace("id: todo", "id: new");
    await h.source.verifyDatabaseFile(h.target, true);
    await operations.replay("undo");
    expect(log.mock.calls[0]?.[1]).toMatchObject({ message: t("button.configurationChanged") });
    expect(h.write).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it.each([
  "---\n\n# Help\n\n```yaml\ndb_view: true\n```\n",
  "---\ndb_view: false\ntags: [\n---\n",
])("does not intercept ordinary Markdown with a misleading marker (%#)", async content => {
  const h = setup(content);
  expect(await h.open()).toBe(false);
  await vi.runAllTimersAsync();
  expect(h.read).toHaveBeenCalledOnce();
});

it("keeps a minimal legacy database discoverable after migrating its type and source rules", async () => {
  const h = setup();
  const disk = { db_view: true, database: { id: "todo", typeFilter: "task", sourceRules: [{ field: "open", op: "truthy" }] } };
  h.cache.set(h.target, structuredClone(disk));
  h.write.mockImplementation(async (_, apply) => apply(disk));
  expect(h.list()).toContain("todo");
  await vi.runAllTimersAsync();
  expect(disk.database).toHaveProperty("sourceRuleTree");
  expect(h.source.parseDatabaseConfig(disk)?.id).toBe("todo");
  expect(h.list()).toContain("todo");
});

it("reads the restored definition when fresh metadata arrives during the last retry", async () => {
  const h = setup(definition.slice(0, -4), true);
  await h.open();
  await vi.advanceTimersByTimeAsync(1501);
  expect(h.read).toHaveBeenCalledTimes(3);
  h.read.mockImplementationOnce(async () => {
    const old = h.disk.content;
    h.target.stat.mtime++;
    h.disk.content = definition.replace("id: todo", "id: fixed");
    h.cache.set(h.target, parse(h.disk.content.slice(4, -4)));
    h.emit("changed");
    return old;
  });
  await vi.runAllTimersAsync();
  expect(h.read).toHaveBeenCalledTimes(5);
  expect(h.list()).toContain("fixed");
});

it.each(["fresh", "stale", "empty", "position", "rules", "missing", "placeholder", "base"])(
  "only syncs complete formulas to matching live records (%s)", async mode => {
    const { DatabaseComputedSyncService } = await import("../data/DatabaseComputedSyncService");
    if (mode === "base") vi.stubGlobal("moment", (await import("moment")).default);
    const key = mode === "position" ? "position" : "amount";
    const formula = mode === "base"
      ? { expression: "this.properties.factor", expressionSyntax: "base" }
      : { expression: key + " * 2" };
    const disk = { db_view: true, factor: 14, database: {
      id: "todo", name: "Tasks", sourceFolder: "Tasks", computedSyncMode: "automatic",
      sourceRuleTree: mode === "rules" ? { type: "group", logic: "and", rules: [{ field: "type", value: "task" }] }
        : mode === "placeholder" ? { type: "expression", expression: "" } : undefined,
      columns: [{ key, type: "number" }, { key: "scaled", type: "computed", computedKey: "scaled" }],
      computedFields: [{ key: mode === "missing" ? "other" : "scaled", label: "scaled", type: "number", ...formula }],
    } };
    const h = setup("---\n" + stringify(disk) + "---\n");
    const row = md("Tasks/row.md");
    h.files.push(row);
    const fields = { [key]: 7, scaled: 99 };
    if (mode !== "empty") h.cache.set(row, { ...fields, [key]: ["position", "stale"].includes(mode) ? 3 : 7 });
    h.write.mockImplementation(async (file, apply) => apply(file === row ? fields : disk));
    const sync = new DatabaseComputedSyncService(h.app, h.source);
    try {
      h.list();
      await h.open();
      await vi.advanceTimersByTimeAsync(6000);
      expect(h.write).not.toHaveBeenCalled();
      const db = h.source.getViewDefFiles().find(entry => entry.file === h.target);
      expect(db).toBeDefined();
      if (mode === "base") await h.source.updateViewDefFile(h.target, { ...db!.config, name: "Updated" });
      sync.requestAll();
      await vi.advanceTimersByTimeAsync(6000);
      expect(fields.scaled).toBe(["fresh", "base"].includes(mode) ? 14 : 99);
    } finally { sync.destroy(); }
  }
);

async function editingView() {
  const h = setup(definition, true);
  await h.open();
  const view = fileView(h);
  Object.assign(view, {
    configSaveTimer: null, clearCellSelection: vi.fn(), viewStateStore: { clear: vi.fn() }, renderViewConfigPanel: vi.fn(),
    toolbarRenderer: { closePopovers: vi.fn() }, chartToolbarRenderer: { closePopover: vi.fn() },
    calendarToolbarRenderer: { closePopover: vi.fn() },
  });
  view.openViewReference(h.target.path);
  h.source.registerViewWriteScope(view.instanceId, () => view.getCurrentEntry()?.sourcePath, () => view.getActiveDb()?.id);
  const disk = parse(definition.slice(4, -4));
  const modify = () => {
    h.disk.content = "---\n" + stringify(disk) + "---\nbody";
    h.target.stat.mtime++;
    h.emit("modify");
  };
  h.write.mockImplementation(async (_, apply) => { apply(disk); modify(); });
  return { h, disk, modify, view };
}

it.each([0, 292])("preserves an unsaved view limit across a body-only sync at %d ms", async delay => {
  const { h, disk, modify, view } = await editingView();
  h.source.onDataChanged(batch => view.handleDataChangeBatch(batch));
  view.setGroupRowLimit(123);
  await vi.advanceTimersByTimeAsync(delay);
  h.read.mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return h.disk.content;
  });
  modify();
  await vi.advanceTimersByTimeAsync(450);
  expect(disk.database.views[0].groupRowLimit).toBe(123);
  expect(view.getActiveDb().views[0].groupRowLimit).toBe(123);
});

it("does not compensate a failed undo onto a same-path replacement", async () => {
  const { h, disk, view } = await editingView();
  view.getActiveDb().name = "saved";
  await view.saveCurrentViewConfig();
  const replacement = md(h.target.path);
  const external = structuredClone(disk);
  external.database.name = "external";
  h.write.mockImplementationOnce(async (_, apply) => {
    h.files[h.files.indexOf(h.target)] = replacement;
    h.emit("delete");
    h.cache.set(replacement, structuredClone(external));
    h.emit("create", replacement);
    apply(disk);
  }).mockImplementation(async (_, apply) => apply(external));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try { await view.undoLastEdit(); } finally { log.mockRestore(); }
  expect(external.database.name).toBe("external");
  expect(h.write).toHaveBeenCalledTimes(2);
});

it.each([false, true])("compensates only the saved configuration on row failure (conflict %s)", async conflict => {
  const { h, disk, modify, view } = await editingView();
  const row = md("database/ToDo/row.md");
  h.files.push(row);
  const entry = view.getCurrentEntry();
  const before = view.cloneDatabaseConfig(entry.config);
  entry.config.name = "changed";
  h.write.mockImplementation(async (file, apply) => {
    if (file === h.target) { apply(disk); modify(); return; }
    if (conflict) disk.database.name = "external";
    modify();
    if (conflict) await vi.advanceTimersByTimeAsync(20);
    throw new Error("row failed");
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(view.commitConfigAndCellChanges(entry, before, [
      { file: row, path: row.path, key: "stage", oldExists: false, newValue: "new" },
    ], "change")).rejects.toThrow("row failed");
    expect(disk.database.name).toBe(conflict ? "external" : before.name);
    expect(log.mock.calls.length).toBe(conflict ? 1 : 0);
  } finally { log.mockRestore(); }
});

it("returns a staged rename to its original path after a definition change", async () => {
  const { h, modify, view } = await editingView();
  const oldPath = "database/ToDo/row.md";
  const row = md(oldPath);
  h.files.push(row);
  h.app.fileManager.renameFile = async (file, path) => {
    const previous = file.path;
    file.path = path;
    h.emit("rename", row, previous);
    if (previous === oldPath) modify();
  };
  await expect(view.executeFileRenamesAtomically([{ oldPath, newPath: "new.md" }], "new")).rejects.toThrow();
  expect(row.path).toBe(oldPath);
});

it.each(["unchanged", "edited", "replaced"])("limits new-note cleanup to the original creation (%s)", async mode => {
  const { h, view, modify } = await editingView();
  let contents = "";
  h.app.vault.create = async (path, text) => {
    const file = md(path);
    h.files.push(file);
    contents = text;
    return file;
  };
  h.app.vault.read = async () => contents;
  const trash = vi.fn();
  h.app.fileManager.trashFile = trash;
  const { file, rollback } = await h.source.createNoteWithRollback("", "new", {}, { sourceInstanceId: view.instanceId });
  modify();
  if (mode === "edited") contents += "user edit";
  if (mode === "replaced") h.files[h.files.indexOf(file)] = md(file.path);
  if (mode === "unchanged") {
    await rollback();
    expect(trash).toHaveBeenCalledWith(file);
  } else {
    await expect(rollback()).rejects.toThrow();
    expect(trash).not.toHaveBeenCalled();
  }
});

it.each(["checking", "moved", "replaced"])("binds a rename batch to its original files (%s)", async mode => {
  const { h, view, modify } = await editingView();
  const row = md("from.md");
  h.files.push(row);
  h.app.fileManager.renameFile = async (file, path) => {
    const old = file.path;
    file.path = path;
    h.emit("rename", row, old);
    if (mode === "moved" && old === "from.md") file.path = "manual.md";
  };
  const rename = view.executeFileRenamesAtomically([{ oldPath: "from.md", newPath: "to.md" }], "new");
  if (mode === "moved") {
    await expect(rename).rejects.toThrow();
    expect(row.path).toBe("manual.md");
    return;
  }
  const batch = await rename;
  modify();
  if (mode === "replaced") h.files[h.files.indexOf(row)] = md("to.md");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try { await batch.rollback(); } finally { log.mockRestore(); }
  const restored = h.app.vault.getAbstractFileByPath("from.md");
  if (mode === "checking") expect(restored).toBe(row);
  else {
    expect(restored).toBeFalsy();
    expect(h.app.vault.getAbstractFileByPath("to.md")).toBeDefined();
  }
});

it.each(["same", "replaced", "changed id", "rename"])("binds embedded history to its original database (%s)", async mode => {
  const { EmbeddedDataOperations } = await import("../views/EmbeddedDataOperations");
  const h = setup(definition, true);
  const row = md("database/ToDo/row.md");
  h.files.push(row);
  const fields = { amount: 1 };
  await h.open();
  h.app.vault.read = async file => file === row ? "---\n" + stringify(fields) + "---\n" : h.disk.content;
  h.write.mockImplementation(async (_, apply) => apply(fields));
  let dbId = "todo";
  const ops = new EmbeddedDataOperations(h.app, h.source, "embed",
    () => ({ path: h.target.path, dbId, viewId: "view" }), () => true, vi.fn());
  expect(await ops.edit(row.path, { amount: 2 })).toBe(true);
  expect(ops.canUndo).toBe(true);
  if (mode === "replaced") {
    const replacement = md(h.target.path);
    h.files[h.files.indexOf(h.target)] = replacement;
    h.emit("delete");
    h.disk.content = definition.replace("ToDo", "OtherFolder");
    h.cache.set(replacement, parse(h.disk.content.slice(4, -4)));
    h.emit("create", replacement);
    await h.source.verifyDatabaseFile(replacement);
  } else if (mode === "rename") {
    const old = h.target.path;
    h.target.path = "renamed.md";
    h.emit("rename", h.target, old);
  } else if (mode === "changed id") {
    dbId = "new";
    h.disk.content = definition.replace("id: todo", "id: new");
    await h.source.verifyDatabaseFile(h.target, true);
  }
  expect(ops.canUndo).toBe(mode === "same");
  await ops.replay("undo");
  expect(fields.amount).toBe(mode === "same" ? 1 : 2);
  expect(ops.canRedo).toBe(mode === "same");
});

it.each(["save", "undo", "lock"])("does not replace newer settings with a stale full view (%s)", async mode => {
  const { h, view, disk, modify } = await editingView();
  if (mode === "undo") {
    view.getActiveDb().name = "local";
    await view.saveCurrentViewConfig();
  }
  disk.database.sourceFolder = "external";
  if (mode !== "lock") {
    modify();
    await vi.advanceTimersByTimeAsync(20);
    expect(h.source.getViewDefFiles()[1].config.sourceFolder).toBe("external");
  }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    if (mode === "undo") await view.undoLastEdit();
    else view.renameView(0, "local");
    await vi.advanceTimersByTimeAsync(500);
    expect(disk.database.sourceFolder).toBe("external");
    expect(disk.database.views[0].name).not.toBe("local");
  } finally { log.mockRestore(); }
});

it.each([false, true])("keeps nonconflicting drafts and honors peer edits (overlap %s)", async overlap => {
  const { h, view, disk } = await editingView();
  Object.assign(view, { isRefreshEligible: () => true, cellRenderer: { hasActiveEditor: () => false } });
  h.source.onViewConfigChanged(mutation => view.handlePeerViewConfigChanged(mutation));
  view.setGroupRowLimit(123);
  const peer = h.source.getViewDefFiles()[1].config;
  peer.name = "peer";
  if (overlap) peer.views[0].groupRowLimit = 55;
  await h.source.updateViewDefFile(h.target, peer, {
    dbId: "todo", dbPath: h.target.path, sourceInstanceId: "second-window", viewId: "view",
  });
  await vi.advanceTimersByTimeAsync(600);
  expect([disk.database.name, disk.database.views[0].groupRowLimit]).toEqual(["peer", overlap ? 55 : 123]);
});

it("accepts consecutive queued edits from the same view and preserves unrelated properties", async () => {
  const { view, disk } = await editingView();
  disk.note = "unrelated";
  view.getActiveDb().name = "first";
  const first = view.saveCurrentViewConfig();
  view.getActiveDb().name = "second";
  await Promise.all([first, view.saveCurrentViewConfig()]);
  expect([disk.database.name, disk.note]).toEqual(["second", "unrelated"]);
});

it.each(["raw", "rename"])("drops obsolete config history across a refresh (%s)", async mode => {
  const { h, view, disk } = await editingView();
  view.getActiveDb().name = "saved";
  await view.saveCurrentViewConfig();
  if (mode === "raw") disk.database.extraKey = "external";
  else disk.database.sourceFolder = "external";
  h.disk.content = "---\n" + stringify(disk) + "---\n";
  await h.source.verifyDatabaseFile(h.target, true);
  if (mode === "rename") {
    const old = h.target.path;
    h.target.path = "changed.md";
    h.emit("rename", h.target, old);
    await view.onRename(h.target);
  } else view.rebuildViewEntries();
  await view.undoLastEdit();
  expect(disk.database[mode === "raw" ? "extraKey" : "sourceFolder"]).toBe("external");
  expect(h.write).toHaveBeenCalledOnce();
});

it.each(["id", "typeFilter"])("accepts immediate edits across legacy %s migration", async migration => {
  const text = migration === "id" ? definition.replace("  id: todo\n", "")
    : definition.replace("  id: todo", "  id: todo\n  typeFilter: task");
  const h = setup(text);
  const view = fileView(h);
  const disk = parse(text.slice(4, -4));
  h.write.mockImplementation(async (_, apply) => apply(disk));
  await h.open();
  view.openViewReference(h.target.path);
  view.getActiveDb().name = "edited";
  await view.saveCurrentViewConfig();
  expect(disk.database.name).toBe("edited");
  expect(disk.database.id).toBeTruthy();
  if (migration === "typeFilter") expect(disk.database.sourceRuleTree).toMatchObject({ field: "type", value: "task" });
});
