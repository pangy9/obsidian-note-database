import { App, TFile } from "obsidian";
import { evaluateBaseComputedFields, scalarizeBaseExpressionValue } from "./BaseExpression";
import { getFileFieldValue } from "./FileFieldObsidian";
import { ComputedFieldEngine } from "./ComputedField";
import { scalarSpread, type FormulaRuntime } from "./SafeEval";
import { ColumnDef, ComputedFieldDef } from "./types";

export interface ComputedEvaluationContext {
  app?: App;
  file?: TFile;
  thisFile?: TFile;
  thisFrontmatter?: Record<string, unknown>;
  /** Read-only derived values (for example Rollups) available to formulas. */
  derivedValues?: RollupValues;
  /** During write-back, Bases note properties include other outputs being persisted. */
  storedKeys?: ReadonlySet<string>;
  /** Use the linked record's current values during Bases normalization. */
  linkedInputs?: RollupSnapshot;
  now?: number;
  /** Lazily supplied on the first actual draw, shared across confirmations. */
  draws?: () => Map<string, number[]>;
}

/** Reuse validated expressions for one view build or one sync, never across schema changes. */
export function createComputedEvaluator(defs: ComputedFieldDef[], columns: ColumnDef[]) {
  const prepared = new ComputedFieldEngine(defs, columns).prepareBatch();
  const evaluate = (frontmatter: Record<string, unknown>, context: ComputedEvaluationContext = {}) =>
    evaluateRow(defs, columns, frontmatter, context, prepared);
  return Object.assign(evaluate, { readOnly: prepared?.readOnly === true });
}

export function evaluateComputedFields(
  defs: ComputedFieldDef[],
  columns: ColumnDef[],
  frontmatter: Record<string, unknown>,
  context: ComputedEvaluationContext = {},
): Record<string, unknown> {
  return evaluateRow(defs, columns, frontmatter, context);
}

// A linked formula can return an iterator or a bound function. Those retain
// references into its inputs, so isolate the data BEFORE running that formula.
// The private input must not appear among the visible or persisted fields.
const formulaInputs = Symbol("rollup formula inputs");
const baseInput = Symbol("rollup property before Bases normalization");
type RollupValues = Record<string, unknown> & {
  [formulaInputs]?: { frontmatter: Record<string, unknown>; values?: Record<string, unknown>; linkedInputs?: RollupSnapshot };
};

export class RollupSnapshot {
  readonly links = new WeakSet<object>();
  private readonly seen: FormulaCopies = new Map();

  copy<T>(value: T): T {
    return copyFormulaInput(value, this.seen, true);
  }

  // Bases reconstructs arrays and objects on its own. Read through untouched
  // proxies without creating a retained wrapper for every normalized child.
  // Dates pass through normalization and still need a private copy.
  forBase(value: object): object {
    if (value instanceof Date) return this.copy(value);
    const local = (this.seen.get(value) ?? value) as { [baseInput]?: object };
    return local[baseInput] ?? local;
  }

  finish(frontmatter: Record<string, unknown>, values: Record<string, unknown>): RollupValues {
    // Even a scalar result can accompany a private edit on a self-link.
    let keepEdits = this.seen.edited;
    // Native Date setters do not trigger proxy traps.
    if (!keepEdits && this.seen.hasDates) {
      for (const [raw, local] of this.seen) {
        if (raw instanceof Date && local instanceof Date && !Object.is(raw.getTime(), local.getTime())) {
          keepEdits = true;
          break;
        }
      }
    }
    if (!keepEdits && !Object.values(values).some(value => Array.isArray(value) && value.some(isReference))) return values;
    // Detach ordinary results from all traversed items, preserving aliases
    // to the source via the same copy map. Only closures and native objects
    // (e.g. iterators) need to keep the original private graph.
    const copies: FormulaCopies = new Map();
    copies.origin = this;
    const display = copyFormulaInput(values, copies);
    // Only the result's reachable aliases can be read again on an unedited
    // row. A custom callback or iterator can also capture hidden references.
    if (!keepEdits && !copies.opaque) {
      for (const [raw, local] of this.seen) if (!copies.has(local)) this.seen.delete(raw);
    }
    const source = this.copy(frontmatter);
    const inputs = keepEdits || copies.retainsInputs
      ? { frontmatter: source, values, linkedInputs: this }
      : { frontmatter: copyFormulaInput(source, copies) };
    Object.defineProperty(display, formulaInputs, { value: inputs });
    return display;
  }
}

function isReference(value: unknown): boolean {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

// Retain aliases, cycles and null-prototype formula literals.
type FormulaCopies = Map<object, object> & {
  retainsInputs?: boolean;
  hasDates?: boolean;
  edited?: boolean;
  opaque?: boolean;
  origin?: RollupSnapshot;
};
function copyFormulaInput<T>(value: T, seen: FormulaCopies, lazy = false): T {
  if (typeof value === "function") seen.opaque = seen.retainsInputs = true;
  if (value === null || typeof value !== "object") return value;
  const prior = seen.get(value);
  if (prior) return prior as T;
  let copy: object;
  if (Array.isArray(value)) copy = [];
  else if (value instanceof Date) {
    // A deferred link may resolve the same Date from another formula.
    if (lazy) seen.hasDates = true;
    else seen.retainsInputs = true;
    copy = new Date(value.getTime());
  } else if (value instanceof RegExp) copy = new RegExp(value.source, value.flags);
  else {
    // Other formula results (e.g. boxed numbers, iterators) need their native internal slots.
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      seen.opaque = seen.retainsInputs = true;
      return value;
    }
    copy = Object.create(prototype) as object;
  }

  const populate = () => {
    if (Array.isArray(value) && Array.isArray(copy)) {
      copy.length = value.length;
      value.forEach((entry: unknown, index) => { copy[index] = copyFormulaInput(entry, seen, lazy); });
      return;
    }
    const properties = Object.getOwnPropertyDescriptors(value);
    // Native Bases link methods resolve files later through this row's date
    // cache. They do not capture ordinary input items like a custom closure.
    const link = seen.origin?.links.has(value);
    for (const descriptor of Object.values(properties)) {
      if (!("value" in descriptor)) continue;
      if (link && typeof descriptor.value === "function") seen.retainsInputs = true;
      else descriptor.value = copyFormulaInput(descriptor.value as unknown, seen, lazy);
    }
    Object.defineProperties(copy, properties);
  };
  if (!lazy || value instanceof Date || value instanceof RegExp) {
    seen.set(value, copy);
    if (lazy) seen.set(copy, copy);
    populate();
    return copy as T;
  }

  // Many rows link to one note. Reading a single item must not retain a full
  // list per row. Materialize a private container only for edits or reflection.
  let ready = false;
  const load = (edit = false) => {
    if (edit) seen.edited = true;
    if (!ready) {
      populate();
      ready = true;
    }
    return copy;
  };
  const local = new Proxy(copy, {
    get(_, key, receiver): unknown {
      if (key === baseInput) return ready ? copy : value;
      if (ready) return Reflect.get(copy, key, receiver);
      if (key === scalarSpread && Array.isArray(value) && !value.some(isReference)) return value;
      const entry: unknown = Reflect.get(value, key, receiver);
      return entry !== null && typeof entry === "object" && Object.prototype.hasOwnProperty.call(value, key)
        ? copyFormulaInput(entry, seen, true) : entry;
    },
    has: (_, key) => Reflect.has(ready ? copy : value, key),
    ownKeys: () => Reflect.ownKeys(load()),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(load(), key),
    set: (_, key, entry: unknown) => Reflect.set(load(true), key, entry),
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(load(true), key, descriptor),
    deleteProperty: (_, key) => Reflect.deleteProperty(load(true), key),
  });
  seen.set(value, local);
  return local as T;
}

function evaluateRow(
  defs: ComputedFieldDef[],
  columns: ColumnDef[],
  frontmatter: Record<string, unknown>,
  context: ComputedEvaluationContext,
  prepared?: ReturnType<ComputedFieldEngine["prepareBatch"]>,
): Record<string, unknown> {
  if (defs.length === 0) return {};
  const snapshot = context.derivedValues?.[formulaInputs];
  let result: Record<string, unknown> = { ...(snapshot?.values ?? context.derivedValues) };
  const derivedKeys = Object.keys(result);
  let linkedInputs = context.linkedInputs ?? snapshot?.linkedInputs;
  if (snapshot) frontmatter = snapshot.frontmatter;
  let isolateInputs = false;
  if (!snapshot?.values && !prepared?.readOnly && !context.linkedInputs) {
    const hasList = derivedKeys.some(key => Array.isArray(result[key]));
    // Ordinary formulas can mutate a list even without a rollup. Never let
    // those edits reach the cached record used to validate a later write.
    if (!hasList && defs.every(def => def.expressionSyntax !== "base")) {
      if (Object.values(frontmatter).some(isReference)) frontmatter = copyFormulaInput(frontmatter, new Map());
    } else {
      linkedInputs ??= new RollupSnapshot();
    }
    if (linkedInputs && (hasList || defs.some(def => def.expressionSyntax !== "base"))) {
      frontmatter = linkedInputs.copy(frontmatter);
      if (derivedKeys.length) result = linkedInputs.copy(result);
      isolateInputs = true;
    }
  }
  // Bug 8: 注入 file.name/file.tags 到普通公式求值上下文（不求值引擎大改，只在 frontmatter 预填）
  let enrichedFrontmatter = frontmatter;
  if (context.app && context.file) {
    const cache = context.app.metadataCache.getFileCache(context.file);
    enrichedFrontmatter = {
      ...frontmatter,
      "file.name": getFileFieldValue(context.file, "file.name", frontmatter, cache, context.app),
      "file.tags": getFileFieldValue(context.file, "file.tags", frontmatter, cache, context.app),
    };
  }
  const runtime: FormulaRuntime = { now: context.now };
  const engine = new ComputedFieldEngine([], columns, runtime);
  let draws: Map<string, number[]> | undefined;
  // Use one private copy for chained formulas. Stored outputs must not
  // shadow newly calculated values, including bare identifier references.
  // A virtual Rollup must also win over an old saved property for a lone formula.
  const inputs = defs.length > 1 || derivedKeys.length > 0
    ? { ...enrichedFrontmatter, ...result } : enrichedFrontmatter;

  const note = context.storedKeys && defs.length > 1 ? { ...frontmatter } : frontmatter;
  for (let pass = 0; pass < defs.length; pass += 1) {
    for (const def of defs) {
      // Replay only the random draws. The formula itself must run again:
      // dynamic references can resolve to a different value on a later pass.
      if (defs.length > 1 || context.draws) {
        let index = 0;
        let samples: number[] | undefined;
        runtime.random = () => {
          if (!samples) {
            draws ??= context.draws?.() ?? new Map<string, number[]>();
            samples = draws.get(def.key) ?? [];
            draws.set(def.key, samples);
          }
          if (index === samples.length) samples.push(Math.random());
          return samples[index++];
        };
      }
      if (def.expressionSyntax === "base") {
        if (!context.app || !context.file) {
          result[def.key] = null;
          continue;
        }
        const evaluated = evaluateBaseComputedFields([def], {
          app: context.app,
          file: context.file,
          frontmatter: note,
          linkedInputs,
          thisFile: context.thisFile,
          thisFrontmatter: context.thisFrontmatter,
          computedFields: defs,
          columns,
          computedValues: result,
          runtime,
          throwOnError: !!context.storedKeys && pass === defs.length - 1,
        }, result);
        result[def.key] = scalarizeBaseExpressionValue(evaluated[def.key]);
      } else {
        const evaluated = prepared?.get(def.expression)?.(inputs, result)
          ?? engine.evaluateSingleDetailed(def.expression, inputs, result);
        if (evaluated.error) {
          if (pass === defs.length - 1) {
            // A failed expression must never be persisted as a blank result.
            if (context.storedKeys) throw new Error(`${def.key}: ${evaluated.error}`);
            console.warn(`ComputedField "${def.key}" evaluation failed:`, evaluated.error, `expression:`, def.expression);
          }
          result[def.key] = null;
        } else {
          result[def.key] = evaluated.value;
        }
      }
      if (defs.length > 1) inputs[def.key] = result[def.key];
      if (note !== frontmatter && context.storedKeys?.has(def.key)) {
        const value = result[def.key] ?? "";
        if (value !== "" || Object.prototype.hasOwnProperty.call(note, def.key)) note[def.key] = value;
      }
    }
  }

  // Keep the public return shape limited to formula definitions. Derived
  // values seed evaluation but remain owned by their own row layer.
  const output = Object.fromEntries(defs.map((def) => [def.key, result[def.key]]));
  // Do not pass a proxy to the host's structured clone or YAML writer.
  return snapshot?.values || isolateInputs ? copyFormulaInput(output, new Map()) : output;
}
