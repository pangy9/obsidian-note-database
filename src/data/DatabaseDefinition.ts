import { configsDeepEqual } from "./FrontmatterPatch";
import { parseSourceRuleTree } from "./SourceRules";
import type { parseDiskFrontmatter } from "./DiskReconcile";

type Frontmatter = Record<string, unknown>;
export type DefinitionProblem = "unterminated" | "yaml" | "marker" | "config" | "missing" | "read";
export type DefinitionState =
  | { kind: "ready"; frontmatter: Frontmatter }
  | { kind: "ordinary" }
  | { kind: "checking" | "blocked"; reason: DefinitionProblem; line?: number };

function mapping(value: unknown): value is Frontmatter {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Obsidian can annotate its cached header with a source range. It is not a YAML field. */
export function sameDefinition(left: Frontmatter, right: Frontmatter): boolean {
  if (left === right) return true;
  const range = (value: unknown) => mapping(value) && mapping(value.start) && mapping(value.end)
    && typeof value.start.offset === "number" && typeof value.end.offset === "number";
  if (!(range(left.position) && !("position" in right)) && !(range(right.position) && !("position" in left))) {
    return configsDeepEqual(left, right);
  }
  return configsDeepEqual({ ...left, position: null }, { ...right, position: null });
}

export function hasDefinitionMarker(fm: Frontmatter): boolean {
  return Object.prototype.hasOwnProperty.call(fm, "db_view") && fm.db_view !== false;
}

/** Flat settings may coexist with a nested ID. In nested files only database.views is a view list. */
export function databaseFields(fm: Frontmatter): Frontmatter {
  return mapping(fm.database) ? { ...fm, ...fm.database, views: fm.database.views } : fm;
}

// The permissive parser drops invalid children. An empty AND would then select every note.
function validSourceRule(value: unknown): boolean {
  if (!mapping(value)) return false;
  if (value.type === "group") {
    return (value.logic === "and" || value.logic === "or")
      && Array.isArray(value.rules) && value.rules.every(validSourceRule);
  }
  if (value.type === "not") return validSourceRule(value.rule);
  if (!parseSourceRuleTree(value)) return false;
  return value.type === "expression" || value.value != null || value.valueType === "null"
    || ["empty", "notempty", "truthy", "hasProperty"].includes(String(value.op));
}

// Allow editing unfinished conditions, but never broaden the set of notes written automatically.
export function completeSourceRules(fm: Frontmatter): boolean {
  const db = databaseFields(fm);
  return (db.sourceRuleTree == null || validSourceRule(db.sourceRuleTree))
    && (!Array.isArray(db.sourceRules) || db.sourceRules.every(validSourceRule));
}

/** Reject damaged containers before the legacy parser can synthesize a default view. */
export function usableDatabaseShape(fm: Frontmatter): boolean {
  if (fm.database !== undefined && (!mapping(fm.database) || !Object.keys(fm.database).length)) return false;
  const db = databaseFields(fm);
  if (db.id != null && typeof db.id !== "string" && typeof db.id !== "number") return false;
  if (!["name", "sourceFolder", "columns", "viewType", "views", "sourceRules", "sourceRuleTree", "newRecordFolder"]
    .some(key => db[key] != null)) return false;
  for (const key of ["columns", "computedFields", "sourceRules", "views"]) {
    const items = db[key];
    if (items !== undefined && (!Array.isArray(items) || !items.every(mapping))) return false;
  }
  if (Array.isArray(db.columns) && db.columns.some(col => !mapping(col) || typeof col.key !== "string")) return false;
  if (db.sourceRuleTree != null && !mapping(db.sourceRuleTree)) return false;
  if (Array.isArray(db.views) && (!db.views.length || db.views.some(view =>
    !mapping(view) || !Object.keys(view).length || (view.viewType != null && typeof view.viewType !== "string")
    || (view.sourceRules !== undefined && !Array.isArray(view.sourceRules))
  ))) return false;
  return (db.sourceFolder == null || typeof db.sourceFolder === "string")
    && (db.name == null || typeof db.name === "string");
}

export function classifyDefinition(fm: Frontmatter, known = false): DefinitionState {
  if (fm.db_view === false) return { kind: "ordinary" };
  if (!Object.prototype.hasOwnProperty.call(fm, "db_view")) {
    return known ? { kind: "blocked", reason: "missing" } : { kind: "ordinary" };
  }
  if (fm.db_view !== true) return { kind: "blocked", reason: "marker" };
  return usableDatabaseShape(fm)
    ? { kind: "ready", frontmatter: fm }
    : { kind: "blocked", reason: "config" };
}

/** A broken YAML document is only a candidate when its header contains the marker.
 * Never search the note body, nested properties or a Markdown code example. */
export function inspectDefinition(
  parsed: ReturnType<typeof parseDiskFrontmatter>, content: string, known: boolean
): DefinitionState {
  if (parsed.ok) return classifyDefinition(parsed.frontmatter, known);
  if (!known) {
    const header = content.split(/\r?\n(?:---[ \t]*(?:\r?\n|$)| {0,3}(?:```|~~~))/, 1)[0];
    const marker = /^(?:db_view|"db_view"|'db_view')[ \t]*:([^\r\n]*)/m.exec(header);
    if (!marker || /^\s*false\s*(?:#.*)?$/i.test(marker[1])) return { kind: "ordinary" };
  }
  const error = parsed.error as { message?: string; mark?: { line?: number }; linePos?: { line: number }[] } | null;
  const yamlLine = error?.mark?.line;
  const oneBased = error?.linePos?.[0]?.line;
  return {
    kind: "blocked",
    reason: error?.message === "unterminated frontmatter block" ? "unterminated" : "yaml",
    line: typeof yamlLine === "number" ? yamlLine + 2 : oneBased && oneBased + 1,
  };
}
