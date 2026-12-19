import { describe, expect, it, vi } from "vitest";
import { QueryEngine } from "../data/QueryEngine";
import { getFilterOperatorsForColumn } from "../data/FilterRules";
import { getQueryColumns } from "../data/QueryColumns";
import { RowPipeline } from "../data/RowPipeline";
import { setLocale } from "../i18n";
import type { ColumnDef, ComputedFieldDef, RowData, ViewConfig } from "../data/types";
import { ViewStateStore } from "../views/ViewStateStore";
vi.mock("obsidian", () => ({ TFile: class {} }));
vi.mock("../data/FileFieldObsidian", () => ({ getRowFileFieldValue: (r: RowData, k: string) => k === "file.name" ? r.file.name : undefined }));
setLocale("en");
const engine = new QueryEngine();
const row = (value: unknown, path = String(value)): RowData => ({ file: { path, name: path, basename: path } as RowData["file"], frontmatter: { value }, computed: {} });
const column = (type: ColumnDef["type"]): ColumnDef => ({ key: "value", label: "Value", type });
describe("typed query consistency", () => {
  it.each([["A10", "B10"], ["001", "1"], ["item-1", "item1"]])("preserves text identity for %s and %s", (a, b) => {
    const rows = [row(a), row(b)];
    expect(engine.applyFilters(rows, [{ field: "value", op: "eq", value: a }], "and", [column("text")])).toEqual([rows[0]]);
    expect(engine.applyFilters(rows, [{ field: "value", op: "neq", value: a }], "and", [column("text")])).toEqual([rows[1]]);
  });
  it("still compares declared numeric values numerically", () => {
    const rows = [row("001"), row(1), row(10)];
    expect(engine.applyFilters(rows, [{ field: "value", op: "eq", value: "1" }], "and", [column("number")])).toEqual(rows.slice(0, 2));
    expect(engine.sort(rows, column("number"), "desc")).toEqual([rows[2], rows[0], rows[1]]);
  });
  it.each([true, "true", "on", "是", 1, 2])("treats %s consistently as checked", value => {
    const checked = row(value, "checked"), unchecked = row(false, "unchecked");
    expect(engine.applyFilters([checked], [{ field: "value", op: "notempty" }], "and", [column("checkbox")])).toEqual([checked]);
    expect(engine.sort([checked, unchecked], column("checkbox"), "asc")).toEqual([unchecked, checked]);
    expect(engine.sortByRules([checked, unchecked], [column("checkbox")], [{ field: "value", direction: "asc" }])).toEqual([unchecked, checked]);
    expect(engine.groupBy([checked], "value", [], column("checkbox"))[0].key).toBe("true");
  });
  it.each([false, "false", "", null, undefined, 0])("treats %s consistently as unchecked", value => {
    const entry = row(value);
    expect(engine.applyFilters([entry], [{ field: "value", op: "empty" }], "and", [column("checkbox")])).toEqual([entry]);
    expect(engine.groupBy([entry], "value", [], column("checkbox"))[0].key).toBe("false");
  });
  it.each<ComputedFieldDef["type"]>(["date", "datetime", "number", "checkbox", "text"])("uses declared formula %s result operators", type => {
    const fields: ComputedFieldDef[] = [{ key: "result", label: "Result", expression: "value", type }];
    expect(getFilterOperatorsForColumn({ key: "result-col", label: "Result", type: "computed", computedKey: "formula.result" }, fields)).toEqual(getFilterOperatorsForColumn({ key: "result-col", label: "Result", type }));
  });
  it("offers numeric comparisons for numeric rollups", () => {
    const col: ColumnDef = { key: "total", label: "Total", type: "rollup", rollupConfig: { relationField: "links", targetField: "value", aggregation: "sum" } };
    expect(getFilterOperatorsForColumn(col).map(([op]) => op)).toContain("gte");
  });
  it("executes a file name filter when name is absent from the schema", () => {
    const config: ViewConfig = { name: "Test", sourceFolder: "", schema: { columns: [column("text")], computedFields: [] }, filters: [{ field: "file.name", op: "contains", value: "apple" }] };
    expect(getQueryColumns(config).map(col => col.key)).toEqual(["file.name", "value"]);
    const records = [row("x", "apple.md"), row("y", "banana.md")].map(r => ({ file: r.file, frontmatter: r.frontmatter }));
    expect(new RowPipeline().build(records, config, new ViewStateStore().get(0, 0, config)).map(r => r.file.path)).toEqual(["apple.md"]);
  });
  it("does not duplicate explicit file.name or offer buttons", () => {
    const config: ViewConfig = { name: "Test", sourceFolder: "", schema: { columns: [{ key: "file.name", label: "Name", type: "text" }, { key: "button", label: "Run", type: "button" }], computedFields: [] } };
    expect(getQueryColumns(config).map(col => col.key)).toEqual(["file.name"]);
  });
});

it("preserves the legacy checkmark spelling in checkbox filters", () => {
  const engine = new QueryEngine();
  const cols = [column("checkbox")];
  const rows = [row("✓", "yes.md"), row(false, "no.md")];
  for (const [op, match] of [["eq", "yes.md"], ["neq", "no.md"], ["notempty", "yes.md"], ["empty", "no.md"]] as const) {
    expect(engine.applyFilters(rows, [{ field: "value", op, value: "true" }], "and", cols).map(r => r.file.path)).toEqual([match]);
  }
});

it("preserves literal legacy text filters when a field is now a checkbox", () => {
  const checked = row("yes", "yes.md"), differentlySpelled = row(true, "true.md"), unchecked = row(false, "no.md");
  const rows = [checked, differentlySpelled, unchecked];
  const cols = [column("checkbox")];
  expect(engine.applyFilters(rows, [{ field: "value", op: "contains", value: "yes" }], "and", cols)).toEqual([checked]);
  expect(engine.applyFilters(rows, [{ field: "value", op: "eq", value: "true" }], "and", cols)).toEqual([checked, differentlySpelled]);
});

describe("explicit empty sort position", () => {
  it.each(["asc", "desc"] as const)("orders blanks independently of %s and uses secondary keys", direction => {
    const rows = [row(0, "zero"), row(null, "c"), row(-4, "negative"), row("", "b"), row("  ", "d"), row(3, "positive"), row(0, "a")];
    delete rows[6].frontmatter.value;
    const filled = direction === "asc" ? ["negative", "zero", "positive"] : ["positive", "zero", "negative"];
    const empty = ["a", "b", "c", "d"];
    for (const emptyPosition of ["first", "last"] as const) {
      const sorted = engine.sortByRules(rows, [column("number")], [
        { field: "value", direction, emptyPosition }, { field: "file.name", direction: "asc" },
      ]);
      expect(sorted.map(r => r.file.name)).toEqual(emptyPosition === "first" ? [...empty, ...filled] : [...filled, ...empty]);
    }
  });

  it.each(["checkbox", "date", "select", "status", "multi-select", "text"] as const)(
    "keeps nonempty %s values separate from missing values", type => {
      const value = type === "checkbox" ? false : type === "multi-select" ? ["A"] : type === "date" ? "2025-03-04" : "A";
      const blank = row(type === "multi-select" ? [] : null), present = row(value);
      expect(engine.sortByRules([blank, present], [column(type)], [
        { field: "value", direction: "asc", emptyPosition: "last" },
      ])).toEqual([present, blank]);
    }
  );

  it("uses the computed value, preserves the old automatic order for existing rules", () => {
    const a = row(null), b = row(0), c = row(-1);
    expect(engine.sortByRules([a, b, c], [column("number")], [{field: "value", direction: "asc"}])).toEqual([c,a,b]);
    a.computed.value = 10;
    b.computed.value = null;
    expect(engine.sortByRules([a, b], [column("number")], [{field: "value", direction: "desc", emptyPosition: "first"}])).toEqual([b,a]);
  });
});
