import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import { stringify } from "yaml";
import { ComputedSyncCoordinator, type ComputedSyncRequest } from "../data/ComputedSyncCoordinator";
import { DatabaseComputedSyncService } from "../data/DatabaseComputedSyncService";
import { ComputedFieldEngine } from "../data/ComputedField";
import { RollupSnapshot } from "../data/ComputedEvaluator";
import { DataSource } from "../data/DataSource";
import type { SourceRuleNode } from "../data/types";

vi.mock("obsidian", async () => ({
  TFile: class {}, TFolder: class {}, Notice: class {}, normalizePath: (path: string) => path,
  getAllTags: () => [], parseYaml: (await import("yaml")).parse,
}));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("activeDocument", { documentElement: { lang: "zh-CN" } });
  vi.stubGlobal("moment", (await import("moment")).default);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("merges work across cancellation and never downgrades a full sync", async () => {
  let cancelled = false;
  const calls: ComputedSyncRequest[] = [];
  const queue = new ComputedSyncCoordinator<string>({
    listTargets: () => [{ path: "todo" }],
    selectRows: (_, paths) => new Set(paths),
    syncTarget: async (_, active, rows) => {
      calls.push(rows);
      if (calls.length === 1) {
        queue.requestChanges(["b", "c"]);
        cancelled = !active();
      }
    },
    setTimer: window.setTimeout, clearTimer: window.clearTimeout,
  });
  queue.requestChanges(["a", "b"]);
  await queue.flushNow();
  await vi.advanceTimersByTimeAsync(5000);
  queue.requestAll();
  queue.requestChanges(["c"]);
  await queue.flushNow();
  queue.requestChanges(["d"]);
  queue.destroy();
  await vi.runAllTimersAsync();
  expect(cancelled).toBe(true);
  expect(calls).toEqual([new Set(["a", "b"]), new Set(["a", "b", "c"]), "database"]);
});

function setup(expression: string, mode?: "rollup" | "base", sourceRuleTree?: SourceRuleNode) {
  const md = (path: string) => Object.assign(new TFile(), {
    name: path, path, extension: "md", stat: { mtime: 1, size: 128, ctime: 1 },
  });
  const def = md("Rows.md"), costs = md("Costs.md"), link = md("Costs/link.md");
  const rows = [md("Rows/a.md"), md("Rows/b.md"), md("Rows/c.md")];
  const columns = mode === "rollup" ? [
    { key: "amount", type: "number" },
    { key: "refs", type: "relation", relationConfig: { targetDatabaseId: "costs" } },
    { key: "total", type: "rollup", rollupConfig: { relationField: "refs", targetField: "amount", aggregation: "sum" } },
  ] : [{ key: "amount", type: "number" }];
  const data = new Map<TFile, Record<string, unknown>>([
    [link, { amount: 7 }],
    [costs, { db_view: true, database: { id: "costs", name: "Costs", sourceFolder: "Costs", columns: [{ key: "amount", type: "number" }] } }],
    [def, { db_view: true, database: {
      id: "rows", name: "Rows", sourceFolder: "Rows", computedSyncMode: "automatic", sourceRuleTree,
      columns: [...columns, { key: "paid", type: "computed", computedKey: "paid" }],
      computedFields: [{ key: "paid", type: "number", expression, expressionSyntax: mode === "base" ? "base" : undefined }],
    } }],
  ]);
  for (const row of rows) data.set(row, { refs: ["[[link]]"], selector: "total", paid: 7, amount: 10 });
  const files = [...data.keys()];
  const metadata = new Map(data);
  const lookup = (path: string) => files.find(f => f.path === path);
  const events = new Map<string, (file: TFile) => void>();
  const on = (event: string, fn: (file: TFile) => void) => events.set(event, fn);
  const write = vi.fn(async (file: TFile, mutate: (fm: Record<string, unknown>) => void) => {
    const copy = structuredClone(data.get(file)!);
    mutate(copy);
    data.set(file, copy);
    metadata.set(file, copy);
  });
  const app = {
    vault: { on, getMarkdownFiles: () => files, getAbstractFileByPath: lookup,
      adapter: { read: async (path: string) => "---\n" + stringify(data.get(lookup(path)!)) + "---\n" } },
    metadataCache: { on, getFileCache: (file: TFile) => ({ frontmatter: metadata.get(file) }), getFirstLinkpathDest: (path: string) => lookup(path) ?? lookup(link.path) },
    fileManager: { processFrontMatter: write },
  } as unknown as App;
  const source = new DataSource(app);
  source.startListening(() => {});
  const sync = new DatabaseComputedSyncService(app, source);
  function change(file: TFile, amount: number) {
    data.set(file, { ...data.get(file), amount });
    metadata.set(file, data.get(file)!);
    file.stat.mtime++;
    events.get("changed")!(file);
  }
  return { sync, source, rows, link, write, change, events, files, metadata, data, def, costs, values: () => rows.map(row => data.get(row)?.paid) };
}

it("reads only the latest changed rows for local formulas, including separate debounced batches", async () => {
  const h = setup("amount * 2");
  const full = vi.spyOn(h.source, "getRecordsForDatabase");
  h.change(h.rows[0], 2);
  await vi.advanceTimersByTimeAsync(1000);
  h.change(h.rows[0], 3);
  h.change(h.rows[1], 5);
  h.change(h.link, 9);
  await vi.advanceTimersByTimeAsync(6500);
  expect(full).not.toHaveBeenCalled();
  expect(h.values()).toEqual([6, 10, 7]);
  expect(h.write).toHaveBeenCalledTimes(2);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([6, 10, 20]);
  expect(h.write).toHaveBeenCalledTimes(3);
  h.sync.destroy();
});

it.each([
  ["field(selector)", "rollup"],
  ['field("to" + "tal")', "rollup"],
  ['file("Costs/link.md").amount', "base"],
  ['file?.("Costs/link.md").amount', "base"],
  ['this("Costs/link.md").amount', "base"],
  ['Array.from(list("Costs/link.md"), file)[0].amount', "base"],
  ['Array.from(list("Costs/link.md"), note.refs[0].asFile)[0].amount', "base"],
  ['(file)("Costs/link.md").amount', "base"],
  ['note.refs[0]["as" + "File"]().amount', "base"],
  ["note.refs[0].asFile?.().amount", "base"],
] as const)("preserves %s on startup and reacts to an external dependency", async (expression, mode) => {
  const h = setup(expression, mode);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.write).not.toHaveBeenCalled();
  h.change(h.link, 15);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([15, 15, 15]);
  h.sync.destroy();
});

it("rechecks membership when a nested source expression depends on another note", async () => {
  const h = setup("amount * 2", undefined, {
    type: "group", logic: "and", rules: [
      { type: "not", rule: { type: "expression", expression: 'file("Costs/link.md").amount <= 10' } },
    ],
  });
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.write).not.toHaveBeenCalled();
  h.change(h.link, 11);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([20, 20, 20]);
  h.sync.destroy();
});

it.each([
  "[10,11][randBetween(0,1)]", "[10,11][Date.now()%2]", "[10,11][Math.floor(Math.random()*2)]",
  'field("amount" + (Date.now() >= 0 ? "" : "X"))', 'field("amount" + (Math.random() >= 0 ? "" : "X"))',
  'Array.of(0).map(field("rand"))[0]', '({f: field("now")}).f()', '[field("rand"), 0][0]()',
  'field("today")', "[today]", 'field("rand")()', 'field("now")()', 'field("daysFromNow")("2030-12-31")',
  "Date()", "Math.random()", "Math?.random()", 'Math?.["random"]()', "(Math).random()", '(Math)["ra" + "ndom"]()',
])("keeps the original refresh scope of %s", async expression => {
  const h = setup(expression);
  h.change(h.rows[0], 11);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.write).toHaveBeenCalledTimes(3);
  h.sync.destroy();
});

it.each([
  "amount * 2", 'field("amount") * 2', "Math.round(amount * 2)",
  'Math["round"](amount * 2)', '(Math)?.["round"](amount * 2)',
  'amount * 2 + field("random")', "amount * 2 + random", 'amount * 2 + field("Math.random")',
  'amount * 2 + (selector == "Math" ? 1 : 0)', 'amount * 2 + field("Date")',
])("ignores unrelated edits with an unused rollup for %s", async expression => {
  const h = setup(expression, "rollup");
  for (const row of h.rows) Object.assign(h.data.get(row)!, { random: 0, "Math.random": 0, Date: 0 });
  h.change(h.rows[0], 11);
  await vi.advanceTimersByTimeAsync(4000);
  h.change(h.link, 12);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.values()).toEqual([22, 7, 7]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.write).toHaveBeenCalledTimes(1);
  h.sync.destroy();
});

it("continues after a host failure and repairs the missed row on the next edit without looping", async () => {
  const h = setup("amount * 2");
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    h.write.mockRejectedValueOnce(new Error("locked"));
    h.change(h.rows[0], 11);
    h.change(h.rows[1], 12);
    await vi.advanceTimersByTimeAsync(30000);
    expect(h.values()).toEqual([7, 24, 7]);
    expect(report).toHaveBeenCalledOnce();
    h.change(h.rows[2], 13);
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([22, 24, 26]);
  } finally {
    report.mockRestore();
    h.sync.destroy();
  }
});

it.each([
  'file["单价"]', 'file["total value"]', 'file["unit-price"]',
  "now()", 'if(note["amount"] > 0, now(), null)', "if(file.size > 0, now(), null)",
  "if(note.link, now(), null)", 'if(file["size"] > 0, now(), null)', 'if(note.amount > 0, now(), "[[none]]")',
])(
  "ignores unrelated edits for local Bases expression %s", async expression => {
    const h = setup(expression, "base");
    const full = vi.spyOn(h.source, "getRecordsForDatabase");
    h.change(h.link, 11);
    await vi.advanceTimersByTimeAsync(6500);
    expect(full).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
    h.sync.destroy();
  }
);

function withHostEvents(h: ReturnType<typeof setup>, delay = 5) {
  h.write.mockImplementation(async (file, mutate) => {
    const copy = structuredClone(h.data.get(file)!);
    mutate(copy);
    h.data.set(file, copy);
    file.stat.mtime++;
    h.events.get("modify")!(file);
    setTimeout(() => {
      h.metadata.set(file, copy);
      h.events.get("changed")!(file);
    }, delay);
  });
}

it("recognizes its own disk reconciliation without hiding a later edit to the same file", async () => {
  const h = setup("amount + rand()");
  withHostEvents(h, 5100);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(40000);
  expect(h.write).toHaveBeenCalledTimes(3);
  h.change(h.rows[1], 200);
  await vi.advanceTimersByTimeAsync(30000);
  expect(h.write).toHaveBeenCalledTimes(6);
  expect(h.values()[1]).toBeGreaterThanOrEqual(200);
  h.sync.destroy();
});

it("uses newly computed values even when the old output is stored in frontmatter", async () => {
  const h = setup("amount * 2");
  const db = h.data.get(h.def)!.database as { columns: unknown[]; computedFields: unknown[] };
  db.columns.push({ key: "charge", type: "computed", computedKey: "charge" });
  db.computedFields.push({ key: "charge", type: "number", expression: "[paid] + paid" });
  h.change(h.rows[0], 15);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.data.get(h.rows[0])).toMatchObject({ paid: 30, charge: 60 });
  expect(h.write).toHaveBeenCalledTimes(1);
  h.sync.destroy();
});

it.each([5, 5300])("propagates through three linked files with metadata delayed %i ms", async delay => {
  const h = setup("if(amount > 10, amount * 2, file(previous).paid)", "base");
  h.rows.forEach((row, i) => Object.assign(h.data.get(row)!, {
    paid: 7 + i, amount: i ? 10 : 11, previous: h.rows[Math.max(0, i - 1)].path,
  }));
  withHostEvents(h, delay);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(45000);
  expect(h.values()).toEqual([22, 22, 22]);
  expect(h.write.mock.calls.length).toBeLessThanOrEqual(6);
  h.sync.destroy();
});

it.each([false, true])("updates a second database without redrawing its input, reversed=%s", async reversed => {
  const h = setup("rand()", undefined, { field: "amount", op: "gt", value: "0" });
  Object.assign(h.data.get(h.costs)!.database as object, {
    sourceFolder: "Rows", computedSyncMode: "automatic",
    columns: [{ key: "paid", type: "number" }, { key: "charge", type: "computed", computedKey: "charge" }],
    computedFields: [{ key: "charge", type: "number", expression: "paid * 2" }],
  });
  // A third writer can be the last one in a coalesced disk event.
  const third = Object.assign(new TFile(), { ...h.def, path: "Other.md", name: "Other.md" });
  const other = structuredClone(h.data.get(h.def)!);
  Object.assign(other.database as object, {
    id: "other", name: "Other",
    columns: [{ key: "amount", type: "number" }, { key: "other", type: "computed", computedKey: "other" }],
    computedFields: [{ key: "other", type: "number", expression: "amount * 3" }],
  });
  h.files.push(third);
  h.data.set(third, other);
  h.metadata.set(third, other);
  if (reversed) h.files.reverse();
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(45000);
  for (const row of h.rows) {
    const result = h.data.get(row)!;
    expect(result.charge).toBe(Number(result.paid) * 2);
    expect(result.other).toBe(30);
  }
  expect(h.write.mock.calls.length).toBeLessThanOrEqual(12);
  h.sync.destroy();
});

it("retains a cross-database update if a user edit cancels a deferred recheck", async () => {
  const calls: ComputedSyncRequest[] = [];
  const queue = new ComputedSyncCoordinator<string>({
    listTargets: () => [{ path: "todo" }],
    selectRows: (_, paths) => new Set(paths),
    syncTarget: async (_, active, rows) => {
      calls.push(rows);
      if (calls.length === 1) {
        queue.requestChanges(["b"], 1);
        expect(active()).toBe(true);
        queue.requestChanges(["c"]);
        expect(active()).toBe(false);
      }
    },
    setTimer: window.setTimeout, clearTimer: window.clearTimeout,
  });
  queue.requestChanges(["a"]);
  await queue.flushNow();
  await queue.flushNow();
  queue.destroy();
  expect(calls).toEqual([new Set(["a"]), "database"]);
});

it.each([".paid", "[selector]"])("finishes a linked chain with equal batch sizes via file(previous)%s", async access => {
  const h = setup("if(amount > 10, amount * 2, file(previous)" + access + ")", "base");
  const last = Object.assign(new TFile(), { ...h.rows[0], name: "d.md", path: "Rows/d.md", stat: { ...h.rows[0].stat } });
  h.rows.push(last);
  h.files.push(last);
  h.rows.forEach((row, i) => {
    const fm = { selector: "paid", paid: [7, 8, 8, 7][i], amount: i ? 10 : 11, previous: h.rows[Math.max(0, i - 1)].path };
    h.data.set(row, fm);
    h.metadata.set(row, fm);
  });
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(60000);
  expect(h.values()).toEqual([22, 22, 22, 22]);
  h.sync.destroy();
});

it.each(["note.paid", "paid", "formula.paid"])("persists the latest formula value via Bases %s", async reference => {
  const h = setup("amount * 2");
  const db = h.data.get(h.def)!.database as { columns: unknown[]; computedFields: unknown[] };
  db.columns.push({ key: "charge", type: "computed", computedKey: "charge" });
  db.computedFields.push({ key: "charge", type: "number", expression: reference + " * 2", expressionSyntax: "base" });
  h.change(h.rows[0], 11);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.data.get(h.rows[0])).toMatchObject({ paid: 22, charge: 44 });
  h.sync.destroy();
});

it("keeps a random input stable across forward references and membership checks", async () => {
  const h = setup("rand()", undefined, { type: "expression", expression: 'file("Costs/link.md").amount > 0' });
  const db = h.data.get(h.def)!.database as { columns: unknown[]; computedFields: unknown[] };
  db.columns.push({ key: "charge", type: "computed", computedKey: "charge" });
  db.computedFields.unshift({ key: "charge", type: "number", expression: "paid * 2" });
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(45000);
  for (const row of h.rows) {
    const fields = h.data.get(row)!;
    expect(fields.charge).toBe(Number(fields.paid) * 2);
  }
  expect(h.write).toHaveBeenCalledTimes(3);
  h.sync.destroy();
});

it("does not feed rollup writes back into random inputs, but still updates when the target changes", async () => {
  const h = setup("[total] + rand()", "rollup");
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(45000);
  expect(h.write).toHaveBeenCalledTimes(3);
  h.change(h.link, 20);
  await vi.advanceTimersByTimeAsync(45000);
  expect(h.write).toHaveBeenCalledTimes(6);
  expect(h.values().every(value => Number(value) >= 20)).toBe(true);
  h.sync.destroy();
});

it("rechecks property enumeration when another database adds a key", async () => {
  const h = setup("amount * 2");
  Object.assign(h.data.get(h.costs)!.database as object, {
    sourceFolder: "Rows", computedSyncMode: "automatic",
    columns: [{ key: "count", type: "computed", computedKey: "count" }],
    computedFields: [{ key: "count", type: "number", expression: "note.keys().length", expressionSyntax: "base" }],
  });
  for (const row of h.rows) {
    const fm = h.data.get(row)!;
    delete fm.paid;
    fm.count = 4;
  }
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(45000);
  for (const row of h.rows) expect(h.data.get(row)).toMatchObject({ paid: 20, count: 5 });
  h.sync.destroy();
});

it.each([
  "note.keys().length", "file.properties.keys().length",
  'if(file.hasProperty("paid"), 4, 3)', 'if(file["hasProperty"]("paid"), 4, 3)',
  'if(file.hasProperty?.("paid"), 4, 3)', 'if((file.hasProperty)("paid"), 4, 3)',
])(
  "rechecks %s after creating the first output property", async expression => {
    const h = setup(expression, "base");
    for (const row of h.rows) delete h.data.get(row)!.paid;
    withHostEvents(h);
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(30000);
    expect(h.values()).toEqual([4, 4, 4]);
    expect(h.write).toHaveBeenCalledTimes(6);
    h.sync.destroy();
  }
);

it("isolates a malformed Bases definition from a healthy automatic database", async () => {
  const h = setup(null as unknown as string, "base");
  Object.assign(h.data.get(h.costs)!.database as object, {
    sourceFolder: "Rows", computedSyncMode: "automatic",
    columns: [{ key: "amount", type: "number" }, { key: "charge", type: "computed", computedKey: "charge" }],
    computedFields: [{ key: "charge", type: "number", expression: "amount * 3" }],
  });
  h.change(h.rows[0], 11);
  await vi.advanceTimersByTimeAsync(15000);
  expect(h.data.get(h.rows[0])!.charge).toBe(33);
  expect(h.values()).toEqual([7, 7, 7]);
  h.sync.destroy();
});

it("re-evaluates dynamic forward references even when the expression draws a random number", async () => {
  const h = setup("randBetween(1, 1) + field(selector)");
  const db = h.data.get(h.def)!.database as { columns: unknown[]; computedFields: unknown[] };
  db.columns.push({ key: "total", type: "computed", computedKey: "total" });
  db.computedFields.push({ key: "total", type: "number", expression: "amount * 2" });
  for (const row of h.rows) h.data.get(row)!.total = 4;
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(7500);
  expect(h.values()).toEqual([21, 21, 21]);
  h.sync.destroy();
});

it.each(["random()", "Math.random()", "now()"])("holds %s steady only while reconciling a linked write", async fn => {
  const h = setup('if(file("Costs/link.md").properties.keys().length > 0, ' + fn + ', null)', "base");
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(30000);
  expect(h.write).toHaveBeenCalledTimes(3);
  const first = h.values();
  h.change(h.link, 15);
  await vi.advanceTimersByTimeAsync(30000);
  expect(h.write).toHaveBeenCalledTimes(6);
  expect(h.values()).not.toEqual(first);
  h.sync.destroy();
});

it.each([
  "note.refs[0].resolvedPath", 'note.refs[0]["resolvedPath"]', "note.refs[0][selector]",
  'note.refs.contains("[[Costs/link]]")', "note.refs[0].values()[1]",
])(
  "updates a resolved wiki link after deletion and recreation via %s", async access => {
    const h = setup("if(" + access + ", 1, 0)", "base");
    for (const row of h.rows) h.data.get(row)!.selector = "resolvedPath";
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([1, 1, 1]);
    h.files.splice(h.files.indexOf(h.link), 1);
    h.events.get("delete")!(h.link);
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([0, 0, 0]);
    h.files.push(h.link);
    h.events.get("create")!(h.link);
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([1, 1, 1]);
    h.sync.destroy();
  }
);

it.each(["formula?.total", "formula[selector]"])("refreshes a rollup read via Bases %s", async expression => {
  const h = setup(expression, "rollup");
  const db = h.data.get(h.def)!.database as { computedFields: { expressionSyntax?: string }[] };
  db.computedFields[0].expressionSyntax = "base";
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.write).not.toHaveBeenCalled();
  h.change(h.link, 15);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([15, 15, 15]);
  h.sync.destroy();
});

it.each(["DAYSFROMNOW", "daysFromNow"])("refreshes %s after the date changes", async fn => {
  vi.setSystemTime(new Date(2026, 11, 1));
  const h = setup(fn + '("2026-12-20")');
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(7000);
  expect(h.values()).toEqual([19, 19, 19]);
  vi.setSystemTime(new Date(2026, 11, 2));
  h.change(h.rows[0], 11);
  await vi.advanceTimersByTimeAsync(7000);
  expect(h.values()).toEqual([18, 18, 18]);
  h.sync.destroy();
});

it.each([
  "field(selector)", 'field("to" + "day")', 'field(amount > 0 ? "today" : "amount")',
  '["today", "amount"].map(field)[0]', '({read: field}).read("today")', "(true ? field : field)(selector)",
])(
  "refreshes dynamic date access %s across midnight", async expression => {
    vi.setSystemTime(new Date(2026, 11, 1, 12));
    const h = setup(expression);
    for (const row of h.rows) h.data.get(row)!.selector = "today";
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(7000);
    expect(h.values()).toEqual(Array(3).fill("2026-12-01"));
    vi.setSystemTime(new Date(2026, 11, 2, 12));
    h.change(h.rows[0], 11);
    await vi.advanceTimersByTimeAsync(7000);
    expect(h.values()).toEqual(Array(3).fill("2026-12-02"));
    h.sync.destroy();
  }
);

it("replays indirect random callbacks when a second database confirms its writes", async () => {
  const h = setup("Array.of(0).map(field(selector))[0]");
  for (const row of h.rows) h.data.get(row)!.selector = "rand";
  Object.assign(h.data.get(h.costs)!.database as object, {
    sourceFolder: "Rows", computedSyncMode: "automatic",
    columns: [{ key: "paid", type: "number" }, { key: "charge", type: "computed", computedKey: "charge" }],
    computedFields: [{ key: "charge", type: "number", expression: "paid * 2" }],
  });
  withHostEvents(h);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(120000);
  for (const row of h.rows) {
    const result = h.data.get(row)!;
    expect(result.charge).toBe(Number(result.paid) * 2);
  }
  expect(h.write.mock.calls.length).toBeLessThanOrEqual(9);
  h.sync.destroy();
});

it.each([undefined, "base"] as const)("keeps stored results after a syntax error in %s", async mode => {
  const h = setup("amount + (", mode);
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    h.change(h.rows[1], 15);
    await vi.advanceTimersByTimeAsync(25000);
    expect(h.values()).toEqual([7, 7, 7]);
    expect(h.write).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
  } finally {
    report.mockRestore();
    h.sync.destroy();
  }
});

it("still writes a deliberately empty formula result", async () => {
  const h = setup('""');
  h.change(h.rows[1], 15);
  await vi.advanceTimersByTimeAsync(7000);
  expect(h.values()).toEqual([7, "", 7]);
  h.sync.destroy();
});

it("writes the current Rollup over a stale bare input, without changing the legacy property", async () => {
  const h = setup("total * 2", "rollup");
  for (const row of h.rows) h.data.get(row)!.total = 42;
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([14, 14, 14]);
  h.change(h.link, 12);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([24, 24, 24]);
  expect(h.rows.map(row => h.data.get(row)!.total)).toEqual([42, 42, 42]);
  h.sync.destroy();
});

it("keeps shared Rollup targets intact between rows and automatic syncs", async () => {
  const h = setup("total[0].prices.pop()", "rollup");
  for (const row of h.rows) Object.assign(h.data.get(row)!, { total: 42, paid: 0 });
  const db = h.data.get(h.def)!.database as { columns: { key: string; rollupConfig: { aggregation: string } }[] };
  db.columns.find(column => column.key === "total")!.rollupConfig.aggregation = "list";
  h.data.get(h.link)!.amount = { prices: [1, 4, 7] };
  for (let pass = 0; pass < 2; pass++) {
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([7, 7, 7]);
    expect(h.source.getRecordSnapshot(h.link.path)?.frontmatter.amount).toEqual({ prices: [1, 4, 7] });
  }
  expect(h.write).toHaveBeenCalledTimes(3);
  h.sync.destroy();
});

function linkComputedTarget(h: ReturnType<typeof setup>, expression: string, aggregation = "list") {
  const db = h.data.get(h.def)!.database as { columns: { key: string; rollupConfig: object }[] };
  const costs = h.data.get(h.costs)!.database as { columns: unknown[]; computedFields: unknown[] };
  costs.columns.push({ key: "cost", type: "computed", computedKey: "cost" });
  costs.computedFields = [{ key: "cost", type: "number", expression }];
  Object.assign(db.columns.find(c => c.key === "total")!.rollupConfig, { aggregation, targetField: "cost" });
}

it.each([
  ["Object(amount)", "IFERROR(total[0] * 2, -1)"],
  ["({ direct: items[0], iter: items.values() })", "IF(total[0].iter.next().value === total[0].direct, 14, -2)"],
  ["({ direct: items[0], first: items.at.bind(items, 0) })", "IF(total[0].first() === total[0].direct, 14, -2)"],
  ["items.values()", "total[0].next().value.prices.pop()"],
  ["[amount, 10].values()", "IFERROR(total[0].next().value * 2, -1)"],
])("preserves built-in results of the linked formula %s when preparing a list", async (target, expression) => {
  const h = setup(expression, "rollup");
  h.data.get(h.link)!.items = [{ prices: [1, 14] }];
  linkComputedTarget(h, target);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.data.get(h.link)!.items).toEqual([{ prices: [1, 14] }]);
  expect(h.values()).toEqual([14, 14, 14]);
  h.sync.destroy();
});

it.each(["sum", "list"])("isolates mutating target formulas during %s aggregation", async aggregation => {
  const h = setup(aggregation === "sum" ? "total" : "total[0]", "rollup");
  h.data.get(h.link)!.items = [1, 14];
  linkComputedTarget(h, "items.pop()", aggregation);
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([14, 14, 14]);
  expect(h.source.getRecordSnapshot(h.link.path)?.frontmatter.items).toEqual([1, 14]);
  h.sync.destroy();
});

it("prepares a shared read-only target once without copying its unrelated lists", async () => {
  const h = setup("SUM([total], 1)", "rollup");
  linkComputedTarget(h, "amount + 2");
  h.data.get(h.link)!.extra = Array(2000).fill("unused");
  const copies = vi.spyOn(RollupSnapshot.prototype, "finish");
  const parse = vi.spyOn(ComputedFieldEngine, "normalizeFormulaExpression");
  try {
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([10, 10, 10]);
    expect(parse.mock.calls.filter(([expr]) => expr === "amount + 2")).toHaveLength(1);
    expect(copies).not.toHaveBeenCalled();
  } finally {
    parse.mockRestore();
    copies.mockRestore();
    h.sync.destroy();
  }
});

it("normalizes mixed Bases targets without losing earlier list edits or changing linked data", async () => {
  const h = setup("total[0]", "rollup");
  linkComputedTarget(h, "note.items[0]");
  const costs = h.data.get(h.costs)!.database as { computedFields: unknown[] };
  costs.computedFields = [
    { key: "trimmed", type: "number", expression: "items.shift()" },
    { key: "cost", type: "number", expression: "note.items[0]", expressionSyntax: "base" },
  ];
  h.data.get(h.link)!.items = [1, 2, 14];
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([14, 14, 14]);
  expect(h.source.getRecordSnapshot(h.link.path)?.frontmatter.items).toEqual([1, 2, 14]);
  h.sync.destroy();
});

it.each([
  ["items.find(Boolean)", "IF(props[0].items.includes(total[0]), 14, -1)"],
  ["items.values()", "props[0].items[0].prices.pop()"],
])("shares file.properties with the same private target used by %s", async (target, expression) => {
  const h = setup(expression, "rollup");
  h.data.get(h.link)!.items = [{ n: 2, prices: [1, 14] }];
  linkComputedTarget(h, target);
  const db = h.data.get(h.def)!.database as { columns: unknown[] };
  db.columns.push({ key: "props", type: "rollup", rollupConfig: {
    relationField: "refs", targetField: "file.properties", aggregation: "list",
  } });
  const costs = h.data.get(h.costs)!.database as { columns: unknown[] };
  costs.columns.push({ key: "file.properties", type: "text" });
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([14, 14, 14]);
  expect(h.source.getRecordSnapshot(h.link.path)?.frontmatter.items).toEqual([{ n: 2, prices: [1, 14] }]);
  h.sync.destroy();
});

it("keeps dates private across rows when a formula follows a deferred Bases link", async () => {
  const h = setup("total[0].asFile().properties.due.setTime(total[0].asFile().properties.due.getTime() + 1)", "rollup");
  Object.assign(h.data.get(h.link)!, { due: new Date(200000), refs: ["[[link]]"], extra: [{ n: 1 }] });
  linkComputedTarget(h, "note.refs");
  const costs = h.data.get(h.costs)!.database as { computedFields: unknown[] };
  costs.computedFields = [
    { key: "cost", type: "number", expression: "note.refs", expressionSyntax: "base" },
    { key: "size", type: "number", expression: "COUNTA(...extra)" },
  ];
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([200001, 200001, 200001]);
  expect(h.data.get(h.link)!.due).toEqual(new Date(200000));
  h.sync.destroy();
});

it.each(["note.refs", "amount"])("preserves self-link edits when returning %s", async target => {
  const h = setup("IF(bag.includes(extra[0]), 14, -1)", "rollup");
  for (const row of h.rows) Object.assign(h.data.get(row)!, { refs: ["[[" + row.path + "]]"], extra: [{ n: 12 }], bag: [] });
  linkComputedTarget(h, target);
  const costs = h.data.get(h.costs)!.database as { sourceFolder: string; computedFields: unknown[]; columns: unknown[] };
  costs.sourceFolder = "Rows";
  costs.columns.push({ key: "fx", type: "computed", computedKey: "fx" });
  costs.computedFields = [
    { key: "cost", type: "number", expression: target, expressionSyntax: target === "note.refs" ? "base" : undefined },
    { key: "fx", type: "number", expression: "bag.push(extra[0])" },
  ];
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([14, 14, 14]);
  h.sync.destroy();
});

it("keeps date aliases between a rolled up Bases link and the row's own link", async () => {
  const h = setup("IF(total[0].asFile().properties.due === linked[0].asFile().properties.due, 14, -1)", "rollup");
  Object.assign(h.data.get(h.link)!, { due: new Date(200000), refs: ["[[link]]"], extra: [{ n: 1 }] });
  linkComputedTarget(h, "note.refs");
  const costs = h.data.get(h.costs)!.database as { computedFields: unknown[] };
  costs.computedFields = [
    { key: "cost", type: "number", expression: "note.refs", expressionSyntax: "base" },
    { key: "size", type: "number", expression: "COUNTA(...extra)" },
  ];
  const rows = h.data.get(h.def)!.database as { computedFields: unknown[] };
  rows.computedFields.unshift({ key: "linked", type: "number", expression: "note.refs", expressionSyntax: "base" });
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([14, 14, 14]);
  expect(h.data.get(h.link)!.due).toEqual(new Date(200000));
  h.sync.destroy();
});

it("isolates dates in pure Bases formulas with only numeric Rollups", async () => {
  const h = setup('file("link").properties.due.setTime(file("link").properties.due.getTime() + 1)', "rollup");
  h.data.get(h.link)!.due = new Date(200000);
  const rows = h.data.get(h.def)!.database as { computedFields: { expressionSyntax?: string }[] };
  rows.computedFields[0].expressionSyntax = "base";
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([200001, 200001, 200001]);
  expect(h.data.get(h.link)!.due).toEqual(new Date(200000));
  h.sync.destroy();
});

it.each(["list", "sum"])("isolates dates resolved by the source's own link alongside %s Rollups", async aggregation => {
  const h = setup("linked[0].asFile().properties.due.setTime(linked[0].asFile().properties.due.getTime() + 1)", "rollup");
  h.data.get(h.link)!.due = new Date(200000);
  const costs = h.data.get(h.costs)!.database as { columns: unknown[] };
  costs.columns.push({ key: "due", type: "text" });
  const rows = h.data.get(h.def)!.database as { computedFields: unknown[]; columns: { key: string; rollupConfig: object }[] };
  Object.assign(rows.columns.find(c => c.key === "total")!.rollupConfig, { aggregation, targetField: aggregation === "list" ? "due" : "amount" });
  rows.computedFields.unshift({ key: "linked", type: "number", expression: "note.refs", expressionSyntax: "base" });
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([200002, 200002, 200002]);
  expect(h.data.get(h.link)!.due).toEqual(new Date(200000));
  h.sync.destroy();
});

it.each(["list", "sum", "avg"])("shares edits within each row after %s aggregation", async aggregation => {
  const h = setup("props.length", "rollup");
  h.data.get(h.link)!.items = [1, 2, 3];
  linkComputedTarget(h, "items.pop()", aggregation);
  const db = h.data.get(h.def)!.database as { columns: unknown[] };
  db.columns.push({ key: "props", type: "rollup", rollupConfig: {
    relationField: "refs", targetField: "items", aggregation: "list",
  } });
  const costs = h.data.get(h.costs)!.database as { columns: unknown[] };
  costs.columns.push({ key: "items", type: "text" });
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([2, 2, 2]);
  expect(h.source.getRecordSnapshot(h.link.path)?.frontmatter.items).toEqual([1, 2, 3]);
  h.sync.destroy();
});

it("counts the current row's remaining self-links after an isolated edit", async () => {
  const h = setup("remaining + refs.length", "rollup");
  for (const row of h.rows) h.data.get(row)!.refs = ["[[" + row.path + "]]"];
  linkComputedTarget(h, "refs.pop()");
  const costs = h.data.get(h.costs)!.database as { sourceFolder: string };
  costs.sourceFolder = "Rows";
  const rows = h.data.get(h.def)!.database as { columns: unknown[] };
  rows.columns.push({ key: "remaining", type: "rollup", rollupConfig: {
    relationField: "refs", targetField: "amount", aggregation: "count",
  } });
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([0, 0, 0]);
  for (const row of h.rows) expect(h.data.get(row)!.refs).toEqual(["[[" + row.path + "]]"]);
  h.sync.destroy();
});

it.each([["prices.sort()[0]", 1], ["prices.pop()", 3], ["SUM(...prices.reverse())", 9]] as const)(
  "isolates local list mutations in %s during incremental and full writes", async (expression, expected) => {
    const h = setup(expression);
    for (const row of h.rows) h.data.get(row)!.prices = [5, 1, 3];
    h.change(h.rows[0], 11);
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([expected, 7, 7]);
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([expected, expected, expected]);
    for (const row of h.rows) {
      expect(h.data.get(row)!.prices).toEqual([5, 1, 3]);
      expect(h.source.getRecordSnapshot(row.path)?.frontmatter.prices).toEqual([5, 1, 3]);
    }
    h.sync.destroy();
  }
);

it("preserves saved results until a damaged rollup target recovers", async () => {
  const h = setup("[total] + 1", "rollup");
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([8, 8, 8]);
  h.write.mockClear();
  const saved = h.data.get(h.costs)!;
  h.data.set(h.costs, { db_view: true, database: { id: "costs" } });
  h.costs.stat.mtime++;
  h.events.get("modify")!(h.costs);
  await vi.advanceTimersByTimeAsync(18000);
  h.change(h.link, 14);
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([8, 8, 8]);
  expect(h.write).not.toHaveBeenCalled();
  h.data.set(h.costs, saved);
  h.costs.stat.mtime++;
  h.events.get("modify")!(h.costs);
  h.events.get("changed")!(h.costs);
  await vi.advanceTimersByTimeAsync(18000);
  expect(h.values()).toEqual([15, 15, 15]);
  h.sync.destroy();
});

it.each([["field(selector)", 7], ["amount * 2", 20]] as const)(
  "protects dependent results only when target metadata is cold for %s", async (expression, expected) => {
    const h = setup(expression, "rollup");
    h.metadata.delete(h.costs);
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([expected, expected, expected]);
    h.sync.destroy();
  }
);

it("still saves a real empty relation when its target is available", async () => {
  const h = setup("total * 2", "rollup");
  h.data.get(h.rows[0])!.refs = [];
  h.sync.requestAll();
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.values()).toEqual([0, 14, 14]);
  h.sync.destroy();
});

it.each(["formula.total * 2", "formula.total + formula.total"])(
  "does not block %s when only an unrelated rollup is unavailable", async expression => {
    const h = setup(expression, "rollup");
    const db = h.data.get(h.def)!.database as { computedFields: { expressionSyntax?: string }[]; columns: object[] };
    db.computedFields[0].expressionSyntax = "base";
    db.columns.push(
      { key: "other", type: "relation", relationConfig: { targetDatabaseId: "unavailable" } },
      { key: "otherTotal", type: "rollup", rollupConfig: { relationField: "other", targetField: "amount", aggregation: "sum" } },
    );
    h.sync.requestAll();
    await vi.advanceTimersByTimeAsync(6500);
    expect(h.values()).toEqual([14, 14, 14]);
    h.sync.destroy();
  }
);
