import { TFile, type App } from "obsidian";
import { createComputedEvaluator, RollupSnapshot } from "./ComputedEvaluator";
import { isFileFieldKey } from "./FileFields";
import { getRowFileFieldValue } from "./FileFieldObsidian";
import { parseRelationValues } from "./RelationLinks";
import { toChartNumber } from "./ChartAggregation";
import { stringifyValue } from "./Stringify";
import type { ColumnDef, DatabaseConfig } from "./types";
import type { NoteRecord } from "./DataSource";

export interface RelationRollupContext {
  app: App;
  sourceRecords: NoteRecord[];
  /** Track resolved links even when a write could still change target membership. */
  trackUnmatchedTargets?: boolean;
  sourceDatabase: DatabaseConfig;
  databases: DatabaseConfig[];
  getRecordsForDatabase(database: DatabaseConfig): NoteRecord[];
}

export interface RelationRollupResult {
  valuesByPath: Map<string, Record<string, unknown>>;
  /** Target paths referenced by the source rows, used to scope refreshes. */
  targetPaths: Set<string>;
}

interface RollupTarget {
  database: DatabaseConfig;
  recordsByPath: Map<string, NoteRecord>;
  evaluate?: ReturnType<typeof createComputedEvaluator>;
}

function targetEvaluator(target: RollupTarget) {
  const { computedFields, columns } = target.database.schema;
  return target.evaluate ??= createComputedEvaluator(computedFields, columns);
}

export function buildRelationRollups(context: RelationRollupContext): RelationRollupResult {
  const valuesByPath = new Map<string, Record<string, unknown>>();
  const targetPaths = new Set<string>();
  const databaseById = new Map(context.databases.map((database) => [database.id, database]));
  const relationColumns = new Map(
    context.sourceDatabase.schema.columns
      .filter((column) => column.type === "relation" && column.relationConfig?.targetDatabaseId)
      .map((column) => [column.key, column])
  );
  const rollupColumns = context.sourceDatabase.schema.columns.filter(
    (column) => column.type === "rollup" && column.rollupConfig
  );
  if (!rollupColumns.length || !context.sourceRecords.length) return { valuesByPath, targetPaths };

  const targetCache = new Map<string, RollupTarget>();

  const getTarget = (relation: ColumnDef) => {
    const targetDatabaseId = relation.relationConfig?.targetDatabaseId;
    if (!targetDatabaseId) return null;
    const cached = targetCache.get(targetDatabaseId);
    if (cached) return cached;
    const database = databaseById.get(targetDatabaseId);
    if (!database) return null;
    const recordsByPath = new Map(
      context.getRecordsForDatabase(database).map((record) => [record.file.path, record])
    );
    const target = { database, recordsByPath };
    targetCache.set(targetDatabaseId, target);
    return target;
  };

  // All aggregations on the same row must see the same target objects, including
  // self-links and raw properties referenced by a linked formula.
  const needsSnapshot = rollupColumns.some(({ rollupConfig: config }) => {
    if (!config || config.aggregation === "count") return false;
    const relation = relationColumns.get(config.relationField);
    const target = relation && getTarget(relation);
    return target && target.database.schema.columns.some(c => c.key === config.targetField && c.type === "computed")
      && !targetEvaluator(target).readOnly;
  });
  for (const sourceRecord of context.sourceRecords) {
    const snapshot = needsSnapshot ? new RollupSnapshot() : undefined;
    const derived: Record<string, unknown> = {};
    for (const rollup of rollupColumns) {
      const config = rollup.rollupConfig!;
      const relation = relationColumns.get(config.relationField);
      const target = relation ? getTarget(relation) : null;
      if (!relation || !target) {
        derived[rollup.key] = emptyRollupValue(config.aggregation);
        continue;
      }
      const relatedRecords: NoteRecord[] = [];
      const seenPaths = new Set<string>();
      const links = sourceRecord.frontmatter[relation.key];
      for (const link of parseRelationValues(snapshot ? snapshot.copy(links) : links)) {
        const resolved = context.app.metadataCache.getFirstLinkpathDest(link.target, sourceRecord.file.path);
        if (!resolved || seenPaths.has(resolved.path)) continue;
        const record = target.recordsByPath.get(resolved.path);
        if (record || context.trackUnmatchedTargets) targetPaths.add(resolved.path);
        if (!record) continue;
        seenPaths.add(resolved.path);
        relatedRecords.push(record);
      }
      derived[rollup.key] = aggregateRollup(
        relatedRecords,
        target,
        config.targetField,
        config.aggregation,
        context.app,
        snapshot
      );
    }
    const values = snapshot?.finish(sourceRecord.frontmatter, derived) ?? derived;
    valuesByPath.set(sourceRecord.file.path, values);
  }
  return { valuesByPath, targetPaths };
}

function aggregateRollup(
  records: NoteRecord[],
  target: RollupTarget,
  targetField: string,
  aggregation: NonNullable<ColumnDef["rollupConfig"]>["aggregation"],
  app: App,
  snapshot?: RollupSnapshot
): unknown {
  if (aggregation === "count") return records.length;
  const column = target.database.schema.columns.find((candidate) => candidate.key === targetField);
  if (column?.type === "rollup") return emptyRollupValue(aggregation);
  const values = records.flatMap((record) => {
    const value = getTargetFieldValue(record, target, column, targetField, app, snapshot);
    return Array.isArray(value)
      ? value.map((entry: unknown) => entry)
      : value == null || value === ""
        ? []
        : [value];
  });
  if (aggregation === "list") {
    const seen = new Set<string>();
    const result: unknown[] = [];
    for (const value of values) {
      const key = stringifyValue(value);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(value);
    }
    return result;
  }
  // Bug T：原先 Number(replace(/[^0-9.-]/)) 会从笔记名/wikilink 随意提取数字（[[Task 42]]→42），
  // 且 Number("")===0 把无数字值当 0 累加。改用 toChartNumber：直接 Number(value)，非数字→null 被过滤。
  const numbers = values
    .map((value) => toChartNumber(value))
    .filter((value): value is number => value != null);
  if (numbers.length === 0) return null;
  const sum = numbers.reduce((total, value) => total + value, 0);
  return aggregation === "avg" ? sum / numbers.length : sum;
}

function getTargetFieldValue(
  record: NoteRecord,
  target: RollupTarget,
  column: ColumnDef | undefined,
  targetField: string,
  app: App,
  snapshot?: RollupSnapshot
): unknown {
  if (isFileFieldKey(targetField)) {
    return getRowFileFieldValue({
      app,
      file: record.file,
      frontmatter: snapshot ? snapshot.copy(record.frontmatter) : record.frontmatter,
      cache: app.metadataCache.getFileCache(record.file),
      computed: {},
    }, targetField);
  }
  if (column?.type === "computed") {
    const { database } = target;
    const thisFile = database.baseThisFilePath
      ? app.vault.getAbstractFileByPath(database.baseThisFilePath)
      : null;
    const evaluate = targetEvaluator(target);
    // Pure Bases already normalizes the record. Its date leaves and
    // deferred links still use the same per-row snapshot.
    const onlyBases = database.schema.computedFields.every(def => def.expressionSyntax === "base");
    const computed = evaluate(
      snapshot && !onlyBases ? snapshot.copy(record.frontmatter) : record.frontmatter,
      {
        app,
        linkedInputs: snapshot,
        file: record.file,
        thisFile: thisFile instanceof TFile ? thisFile : undefined,
        thisFrontmatter: thisFile instanceof TFile
          ? app.metadataCache.getFileCache(thisFile)?.frontmatter
          : undefined,
      }
    );
    return computed[column.computedKey || column.key];
  }
  const raw = record.frontmatter[targetField];
  return snapshot ? snapshot.copy(raw) : raw;
}

function emptyRollupValue(aggregation: NonNullable<ColumnDef["rollupConfig"]>["aggregation"]): unknown {
  return aggregation === "count" ? 0 : aggregation === "list" ? [] : null;
}
