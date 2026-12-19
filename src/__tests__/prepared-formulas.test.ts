import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createComputedEvaluator, evaluateComputedFields, RollupSnapshot } from "../data/ComputedEvaluator";
import { ComputedFieldEngine } from "../data/ComputedField";
import { RowPipeline } from "../data/RowPipeline";
import { ViewStateStore } from "../views/ViewStateStore";
import { TFile } from "obsidian";
import type { ColumnDef, ComputedFieldDef, ViewConfig } from "../data/types";

vi.mock("obsidian", () => ({ TFile: class {}, getAllTags: () => [] }));

beforeEach(() => {
  vi.stubGlobal("window", { activeDocument: { documentElement: { lang: "en" } } });
  vi.stubGlobal("moment", () => ({ format: () => "2026-12-18" }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const columns: ColumnDef[] = [
  { key: "amount", label: "金额", type: "number" },
  { key: "paid", label: "已付", type: "computed", computedKey: "paid" },
  { key: "roll", label: "汇总", type: "rollup" },
];
function defs(...expressions: string[]): ComputedFieldDef[] {
  return expressions.map((expression, i) => {
    const key = ["total", "paid", "cost"][i];
    return { key, label: key, expression, type: "number" };
  });
}

it("prepares once per batch and reads fresh inputs on every row and formula pass", () => {
  const formulas = defs("IF([金额] > 0, paid + [已付], 0)", "cost * 2", "ROUND(amount + [汇总], 1)");
  const normalize = vi.spyOn(ComputedFieldEngine, "normalizeFormulaExpression");
  const evaluate = createComputedEvaluator(formulas, columns);
  const row = { amount: "￥2,500", paid: 17, cost: -1, roll: 999 };
  expect(evaluate(row, { derivedValues: { roll: 1 } })).toEqual({ total: 10004, paid: 5002, cost: 2501 });
  row.amount = "2";
  expect(evaluate(row, { derivedValues: { roll: 3 } })).toEqual({ total: 20, paid: 10, cost: 5 });
  expect(row).toEqual({ amount: "2", paid: 17, cost: -1, roll: 999 });
  expect(normalize).toHaveBeenCalledTimes(3);
});

it.each([
  ["amount * 2", "amount + 1", "amount * 4"],
  ["[金额] ?? 0", "field('amount')", "total + paid"],
  ["amount ? SUM(amount, 5) : -1", "total * 4", "[已付] / 2"],
  ["paid + 1", "total + 1"],
  ["amount === undefined", "IFERROR(1 / amount, 42)"],
  ["[汇总] + roll"],
  ["CONCAT(UPPER(name), LEN(name))"],
])("matches ordinary evaluation for %s", (...expressions) => {
  const formulas = defs(...expressions);
  const evaluate = createComputedEvaluator(formulas, columns);
  for (const row of [{ amount: 3, paid: 8, total: 1 }, {}, { name: "abc", amount: "¥23", roll: 9 }, { amount: null }]) {
    const context = { derivedValues: { roll: 10 } };
    expect(evaluate(row, context)).toEqual(evaluateComputedFields(formulas, columns, row, context));
  }
});

it.each(["rand()", "today", "field(key)", "field('today')", "Math.random()", "now()", "x.map(abs)", "Date.now()", "if (x) return 1", "amount +", "constructor"])(
  "leaves %s to the full evaluator", expression => {
    expect(new ComputedFieldEngine(defs("amount", expression), columns).prepareBatch()?.has(expression)).toBe(false);
  }
);

it("never converts malformed formulas into a blank write", () => {
  const evaluate = createComputedEvaluator(defs("1 +"), columns);
  expect(() => evaluate({}, { storedKeys: new Set(["total"]) })).toThrow(/total/);
});

it("matches Object.entries for non-enumerable and inherited bare values", () => {
  const read = defs("amount ?? 0");
  const hidden = Object.defineProperty({}, "amount", { value: 9 });
  expect(createComputedEvaluator(read, columns)(hidden)).toEqual({ total: 0 });
  const formulas = [{ ...read[0], key: "__proto__", expression: "payload" }, ...read];
  const row = { payload: { amount: 19 } };
  const context = { storedKeys: new Set(["total"]) };
  expect(createComputedEvaluator(formulas, columns)(row, context).total).toBe(0);
  expect(evaluateComputedFields(formulas, columns, row, context).total).toBe(0);
});

it("accelerates ordinary expressions alongside volatile and dynamic fields without changing draws", () => {
  const formulas = defs("paid + cost", "rand()", "field(key) * 2");
  const random = vi.spyOn(Math, "random").mockReturnValueOnce(0.25).mockReturnValueOnce(0.75);
  const evaluate = createComputedEvaluator(formulas, columns);
  const row = { amount: 10, key: "amount", paid: 15 };
  expect(evaluate(row)).toEqual({ total: 20.25, paid: 0.25, cost: 20 });
  expect(evaluate(row)).toEqual({ total: 20.75, paid: 0.75, cost: 20 });
  expect(random).toHaveBeenCalledTimes(2);
});

it("propagates runtime errors from a successfully prepared expression before writing", () => {
  const formulas = defs("IF()");
  expect(new ComputedFieldEngine(formulas, columns).prepareBatch()?.has("IF()")).toBe(true);
  expect(() => createComputedEvaluator(formulas, columns)({}, { storedKeys: new Set(["total"]) })).toThrow(/total/);
});

it("keeps random draws scoped to the consuming formula during implicit conversion", () => {
  const formulas = defs("({valueOf: randBetween.bind(null, 1, 10)})", "cost == null ? rand() : 7", "total * 2");
  const draws = new Map<string, number[]>();
  vi.spyOn(Math, "random").mockReturnValueOnce(0.1).mockReturnValueOnce(0.7);
  const result = createComputedEvaluator(formulas, columns)({}, { draws: () => draws, storedKeys: new Set(["cost"]) });
  expect(result.cost).toBe(16);
  expect(draws).toEqual(new Map([["paid", [0.1]], ["cost", [0.7]]]));
});

it("does not turn a failed conversion into a successful write with an extra retry", () => {
  const formulas = defs("({valueOf: [].shift.bind([{}, {}, 4])})", "total * 2");
  const evaluate = createComputedEvaluator(formulas, columns);
  expect(() => evaluate({}, { storedKeys: new Set(["paid"]) })).toThrow(/paid/);
});

it("handles shadowed Math and static math calls without reusing a previous row", () => {
  const formulas = defs("IFERROR(Math.max(amount, 2), -1)");
  const evaluate = createComputedEvaluator(formulas, columns);
  expect(evaluate({ amount: 3 })).toEqual({ total: 3 });
  expect(evaluate({ amount: 4, Math: {} })).toEqual({ total: -1 });
  expect(evaluate({ amount: 1 })).toEqual({ total: 2 });
});

it("uses the same live Rollup for bracket and bare references with a single formula", () => {
  const formulas = defs("[汇总] + roll");
  const row = { roll: 99 };
  const context = { derivedValues: { roll: 7 } };
  expect(evaluateComputedFields(formulas, columns, row, context)).toEqual({ total: 14 });
  expect(createComputedEvaluator(formulas, columns)(row, context)).toEqual({ total: 14 });
  expect(row.roll).toBe(99);
});

it("rebinds column labels on rebuild before filtering and sorting the full query", () => {
  const pipeline = new RowPipeline();
  const view: ViewConfig = {
    name: "Amounts", sourceFolder: "", pageSize: 1,
    schema: {
      columns: [
        { key: "a", label: "金额", type: "number" }, { key: "b", label: "其他", type: "number" },
        { key: "total", label: "合计", type: "computed", computedKey: "total" },
      ],
      computedFields: defs("[金额] * 2"),
    },
    filters: [{ field: "total", op: "gte", value: "4" }],
    sortRules: [{ field: "total", direction: "desc" }],
  };
  const records = [1, 2, 3].map(a => ({
    file: Object.assign(new TFile(), { path: a + ".md", name: a + ".md" }),
    frontmatter: { a, b: 5 - a, total: 99 },
  }));
  const query = () => pipeline.build(records, view, new ViewStateStore().get(0, 0, view))
    .map(r => [r.file.path, r.computed.total]);
  expect(query()).toEqual([["3.md", 6], ["2.md", 4]]);
  view.schema.columns[0].label = "其他";
  view.schema.columns[1].label = "金额";
  expect(query()).toEqual([["1.md", 8], ["2.md", 6], ["3.md", 4]]);
  records[2].frontmatter.b = 10;
  expect(query()[0]).toEqual(["3.md", 20]);
});

it("isolates nested list Rollups shared by rows, including the target record", () => {
  const view: ViewConfig = {
    name: "Items", sourceFolder: "",
    schema: { columns, computedFields: defs("roll[0].prices.pop()") },
  };
  const records = [99, 88].map(roll => ({
    file: Object.assign(new TFile(), { path: roll + ".md", name: roll + ".md" }),
    frontmatter: { roll },
  }));
  const target = { prices: [4, 7] };
  const derived = new Map(records.map(r => [r.file.path, { roll: [target] }]));
  const rows = new RowPipeline().build(records, view, new ViewStateStore().get(0, 0, view), undefined, derived);
  expect(rows.map(r => r.computed.total)).toEqual([7, 7]);
  expect(rows.map(r => r.computed.roll)).toEqual([[{ prices: [4, 7] }], [{ prices: [4, 7] }]]);
  expect(target.prices).toEqual([4, 7]);
  expect(records.map(r => r.frontmatter.roll)).toEqual([99, 88]);
});

it("preserves shared references across list Rollups and the current row", () => {
  const due = new Date("2026-10-19");
  const item = { amount: 12 };
  const context = { derivedValues: { roll: [item, due], other: [item] } };
  const evaluate = createComputedEvaluator(defs("IF(roll.includes(other[0]) && roll.includes(due), 1, 0)"), columns);
  expect(evaluate({ due }, context)).toEqual({ total: 1 });
});

it("preserves formula object conversion errors inside list Rollups", () => {
  const value = Object.assign(Object.create(null) as object, { amount: 3 });
  const context = { derivedValues: { roll: [value] }, storedKeys: new Set(["total"]) };
  expect(() => createComputedEvaluator(defs("CONCAT(roll)"), columns)({}, context)).toThrow(/total/);
  expect(createComputedEvaluator(defs("IFERROR(CONCAT([汇总]), 7)"), columns)({}, context).total).toBe(7);
});

it("distinguishes property reads from method calls when sharing large Rollup inputs", () => {
  const inputs = { amount: 7, extra: [{ amount: 2 }] };
  const evaluate = createComputedEvaluator(defs("ROUNDUP(amount * 2, 2)", "extra[0].amount + total"), columns);
  expect(evaluate.readOnly).toBe(true);
  expect(evaluate(inputs)).toEqual({ total: 14, paid: 16 });
  expect(createComputedEvaluator(defs("extra.pop()"), columns).readOnly).toBe(false);
  expect(createComputedEvaluator(defs("extra[0].items.sort()"), columns).readOnly).toBe(false);
});

it("keeps random functions on the live runtime even alongside simple reads", () => {
  const evaluate = createComputedEvaluator(defs("Math.random()", "randBetween(3, 5)", "amount"), columns);
  expect(evaluate.readOnly).toBe(true);
  const draws = new Map([["total", [0.5]], ["paid", [0.25]]]);
  expect(evaluate({ amount: 3 }, { draws: () => draws })).toEqual({ total: 0.5, paid: 3, cost: 3 });
});

it("preserves the identity of inserted objects and returns cloneable lists", () => {
  const roll = [{ x: 1 }];
  const evaluate = createComputedEvaluator(defs("({ x: 7 })", "IF(roll.push(total), roll.at(-1) === total, false)", "roll.reverse()"), columns);
  const result = evaluate({}, { derivedValues: { roll } });
  expect(result.paid).toBe(true);
  expect(roll).toEqual([{ x: 1 }]);
  expect(structuredClone(result)).toEqual(result);
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);
});

it("skips nested items of unrelated lists during isolation", () => {
  const read = vi.fn(() => ["amount"]);
  const unused = new Proxy({ amount: 1 }, { ownKeys: read });
  const evaluate = createComputedEvaluator(defs("prices.at(0) * 2 + roll.pop() - 5"), columns);
  expect(evaluate({ prices: [7], extra: [unused] }, { derivedValues: { roll: [5] } })).toEqual({ total: 14 });
  expect(read).not.toHaveBeenCalled();
});

it("prepares read-only spreads and conversions while respecting shadows and mutations", () => {
  const formulas = defs("SUM(...prices)", "IFERROR(Number(amount) + total, -1)");
  const evaluate = createComputedEvaluator(formulas, columns);
  expect(evaluate.readOnly).toBe(true);
  const row = { amount: "7", prices: [1, 3] };
  expect(evaluate(row)).toEqual({ total: 4, paid: 11 });
  expect(evaluate({ ...row, Number: 3 })).toEqual({ total: 4, paid: -1 });
  expect(evaluate({ ...row, prices: [9] })).toEqual({ total: 9, paid: 16 });
  expect(createComputedEvaluator(defs("SUM(...prices.reverse())"), columns).readOnly).toBe(false);
  expect(createComputedEvaluator(defs("field(names.pop())"), columns).readOnly).toBe(false);
});

it("reads one linked item without enumerating unused list items or maps", () => {
  const enumerate = vi.fn(() => ["n"]);
  const unused = new Proxy({ n: 2 }, { ownKeys: enumerate });
  const read = vi.fn(() => unused);
  const prices = [{ n: 7 }, unused];
  Object.defineProperty(prices, 1, { get: read });
  const evaluate = createComputedEvaluator(defs("IF(roll.pop(), prices.at(0), 0)"), columns);
  const result = evaluate({ prices, unrelated: unused }, { derivedValues: { roll: [5] } });
  expect(structuredClone(result.total)).toEqual({ n: 7 });
  expect(read).not.toHaveBeenCalled();
  expect(enumerate).not.toHaveBeenCalled();
});

it("preserves aliases when a formula reads an object before reordering its list", () => {
  const item = { n: 2 };
  const roll = [item, { n: 3 }];
  const evaluate = createComputedEvaluator(defs("roll.at(0) === roll.reverse().at(-1)"), columns);
  expect(evaluate({}, { derivedValues: { roll } })).toEqual({ total: true });
  expect(roll[0]).toBe(item);
});

it("keeps native read-only list calls fast without sharing arbitrary callback inputs", () => {
  const evaluate = createComputedEvaluator(defs("extra.filter(Boolean).at(-1).n", "SUM(...prices.map(Number))", "IF(name.startsWith('A'), name.replace('A', 'B'), name)"), columns);
  const row = { name: "A1", extra: [{ n: 1 }, null, { n: 7 }], prices: ["4", "5"] };
  expect(evaluate.readOnly).toBe(true);
  expect(evaluate(row)).toEqual({ total: 7, paid: 9, cost: "B1" });
  expect(createComputedEvaluator(defs("extra.map(prices.pop.bind(prices))"), columns).readOnly).toBe(false);
  const shadow = createComputedEvaluator(defs("IFERROR(extra.filter(Boolean).at(-1).n, -1)"), columns);
  expect(shadow({ ...row, Boolean: 0 })).toEqual({ total: -1 });
});

it("detaches plain results from traversed lists while preserving aliases to source fields", () => {
  const item = { n: 7, data: [1, 2] };
  const snapshot = new RollupSnapshot();
  const linked = snapshot.copy({ entries: [{ n: 0 }, item] });
  const last = (linked.entries as object[]).filter(Boolean).at(-1);
  const source = { current: item };
  const rollups = snapshot.finish(source, { roll: [last] });
  const evaluate = createComputedEvaluator(defs("IF(roll[0] === current, current.data.pop(), -1)"), columns);
  expect(evaluate(source, { derivedValues: rollups }).total).toBe(2);
  expect(evaluate(source, { derivedValues: rollups }).total).toBe(2);
  expect(rollups.roll).toEqual([item]);
  expect(item.data).toEqual([1, 2]);
});

it("lets Bases normalize raw list items without sharing mutable dates or losing edits", () => {
  const snapshot = new RollupSnapshot();
  const original = { due: new Date("2026-10-19"), entries: [{ data: [3, 5] }] };
  const target = snapshot.copy(original);
  const raw = snapshot.forBase(target.entries);
  expect(raw).toBe(original.entries);
  const due = snapshot.forBase(original.due) as Date;
  expect(due).toBe(target.due);
  due.setUTCFullYear(2030);
  expect(original.due.getUTCFullYear()).toBe(2026);
  target.entries[0].data.pop();
  expect(snapshot.forBase(original.entries[0].data)).toEqual([3]);
  expect(original.entries[0].data).toEqual([3, 5]);
});

it("prepares ordinary formulas beside Bases without sharing linked inputs", () => {
  const formulas = defs("file.links", "COUNTA(...extra)");
  formulas[0].expressionSyntax = "base";
  const plan = new ComputedFieldEngine(formulas, columns).prepareBatch();
  expect(plan?.has("file.links")).toBe(false);
  expect(plan?.has("COUNTA(...extra)")).toBe(true);
  expect(plan?.readOnly).toBe(false);
});

it("spreads scalars from the current list and keeps object arguments private", () => {
  const roll = [2, 3];
  const evaluate = createComputedEvaluator(defs("SUM(...roll) + roll.pop() + SUM(...roll)"), columns);
  expect(evaluate({}, { derivedValues: { roll } }).total).toBe(10);
  expect(roll).toEqual([2, 3]);
  const entries = [{ items: [2, 3] }];
  const pop = createComputedEvaluator(defs("Array(...roll)[0].items.pop()"), columns);
  expect(pop({}, { derivedValues: { roll: entries } }).total).toBe(3);
  expect(entries[0].items).toEqual([2, 3]);
});

it("keeps nested date and list identities after releasing unrelated traversed items", () => {
  const row = { due: new Date(200000), data: [{ n: 1 }] };
  const snapshot = new RollupSnapshot();
  const linked = snapshot.copy({ extra: [{ row }, { row: null }] });
  const first = linked.extra.filter(Boolean)[0].row!;
  const values = snapshot.finish(row, { roll: [{ due: first.due, data: first.data }] });
  const evaluate = createComputedEvaluator(defs("roll[0].due === due && roll[0].data === data"), columns);
  expect(evaluate(row, { derivedValues: values }).total).toBe(true);
});

it("discards unmodified Dates after scalar aggregation but keeps edits local to a self-link", () => {
  const row = { due: new Date(17) };
  const snapshot = new RollupSnapshot();
  const scalar = { roll: 7 };
  expect(snapshot.forBase(row.due)).not.toBe(row.due);
  expect(snapshot.finish(row, scalar)).toBe(scalar);
  const edited = new RollupSnapshot();
  edited.copy(row.due).setTime(23);
  const evaluate = createComputedEvaluator(defs("due.getTime() + roll"), columns);
  expect(evaluate(row, { derivedValues: edited.finish(row, scalar) }).total).toBe(30);
  expect(row.due.getTime()).toBe(17);
});
