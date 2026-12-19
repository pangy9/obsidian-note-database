import { App, Notice, TFile } from "obsidian";
import { t } from "../i18n";
import { baseReadsOtherFiles, baseReadsProperty, baseReadsRollup } from "./BaseExpression";
import { getComputedStorageKey } from "./ColumnDisplay";
import { ComputedSyncCoordinator, ComputedSyncRequest, ComputedSyncTarget } from "./ComputedSyncCoordinator";
import { ComputedFieldEngine } from "./ComputedField";
import { createComputedEvaluator } from "./ComputedEvaluator";
import { DataChange, DataSource, NoteRecord } from "./DataSource";
import { completeSourceRules, sameDefinition } from "./DatabaseDefinition";
import { buildRelationRollups } from "./RelationRollup";
import { safeString } from "./SafeString";
import { normalizeComputedSyncMode } from "./ComputedSync";
import { scanFormulaSegments } from "./FormulaTokenizer";
import { getSourceRuleTree } from "./SourceRules";
import { DatabaseConfig, SourceRuleNode, generateId } from "./types";
import { assertWriteValid, WriteInvalidatedError } from "./WriteValidity";

interface AutomaticWrite {
  database: string;
  path: string;
  stamp?: string;
  frontmatter: Record<string, unknown>;
  keys: string[];
  confirmed?: boolean;
  rollupTarget?: boolean;
  addedProperty: boolean;
  wave: symbol;
  depth: number;
}

interface SyncChange extends DataChange {
  echo?: AutomaticWrite;
}

interface DatabaseSyncTarget extends ComputedSyncTarget {
  config: DatabaseConfig;
}

// Without keys, look for external dependencies. For a local write confirmation,
// check whether the changed properties can affect membership in this source.
function sourceDependsOn(node?: SourceRuleNode, keys?: string[], pathsChanged = false): boolean {
  if (!node || typeof node !== "object") return false;
  if (!("type" in node)) {
    if (!keys) return node.field === "file.backlinks" || node.op === "hasLink";
    return keys.includes(node.field) || ((node.op === "hasTag" || node.field === "file.tags") && keys.includes("tags"));
  }
  if (node.type === "expression") return keys ? baseReadsProperty(node.expression, keys) : baseReadsOtherFiles(node.expression, pathsChanged);
  if (node.type === "not") return sourceDependsOn(node.rule, keys, pathsChanged);
  return Array.isArray(node.rules) && node.rules.some(rule => sourceDependsOn(rule, keys, pathsChanged));
}

function hasDynamicField(expression: string): boolean {
  return scanFormulaSegments(expression).some(segment =>
    (segment.kind === "identifier" && segment.text === "field")
    || (segment.kind === "field-call"
      && !/^field\s*\(\s*(?:"[^"\\]*"|'[^'\\]*')\s*\)$/.test(expression.slice(segment.start, segment.end)))
  );
}

function readsRollup(schema: DatabaseConfig["schema"], keys: Set<string>): boolean {
  return keys.size > 0 && schema.computedFields.some(def => typeof def.expression === "string" && (
    hasDynamicField(def.expression)
    || (def.expressionSyntax === "base" && baseReadsRollup(def.expression, keys))
    || ComputedFieldEngine.extractDependencies(def.expression, schema.columns).some(key => keys.has(key))
  ));
}

/** An unavailable database is not proof that its relation is empty. Pin the
 *  definitions needed by stored formulas through the final host write. */
export function rollupWriteGuard(
  source: DataSource, schema: DatabaseConfig["schema"], resolve: (id: string) => TFile | undefined,
): () => boolean {
  const guards = new Map<string, () => boolean>();
  for (const column of schema.columns) {
    if (column.type !== "rollup" || !readsRollup(schema, new Set([column.key]))) continue;
    const relation = schema.columns.find(c => c.type === "relation" && c.key === column.rollupConfig?.relationField);
    const id = relation?.relationConfig?.targetDatabaseId;
    if (!id) return () => false;
    if (guards.has(id)) continue;
    const file = resolve(id);
    if (!file) return () => false;
    const state = source.getDatabaseFileState(file);
    if (state.kind !== "ready" || !completeSourceRules(state.frontmatter)) return () => false;
    guards.set(id, source.definitionWriteGuard(file.path, id));
  }
  const checks = [...guards.values()];
  return () => checks.every(check => check());
}

/** One automatic computed-result writer for the whole plugin instance. */
export class DatabaseComputedSyncService {
  // A confirmation may need another pass over a linked formula. Keep its
  // clock and random inputs stable until a real edit starts a new wave.
  private wave = Symbol();
  private waveFiles = 0;
  private waveTime?: number;
  private draws = new Map<string, Map<string, number[]>>();

  private resetWave(): void {
    this.wave = Symbol();
    this.waveFiles = 0;
    this.waveTime = undefined;
    this.draws.clear();
  }

  private readonly lastWrites = new WeakMap<TFile, AutomaticWrite>();
  private readonly sourceInstanceId = generateId();
  private readonly coordinator: ComputedSyncCoordinator<SyncChange, DatabaseSyncTarget>;
  private readonly unsubscribeData: () => void;
  private readonly unsubscribeConfig: () => void;

  constructor(private readonly app: App, private readonly dataSource: DataSource) {
    this.coordinator = new ComputedSyncCoordinator<SyncChange, DatabaseSyncTarget>({
      listTargets: () => this.getTargets(),
      selectRows: (target, changes) => this.selectRows(target, changes),
      syncTarget: (path, shouldContinue, rows, depth) => this.syncDatabase(path, shouldContinue, rows, depth),
      setTimer: (callback, delay) => window.setTimeout(callback, delay),
      clearTimer: (timer) => window.clearTimeout(timer),
      onError: (path, error) => {
        console.error(`Note Database: automatic computed sync failed for ${path}`, error);
        new Notice(t("errors.updateFailed", { error: String(error) }));
      },
    });
    this.unsubscribeData = this.dataSource.onDataChanged((batch) => {
      const changes = batch.changes
        .filter(change => !change.discoveryOnly && change.sourceInstanceId !== this.sourceInstanceId)
        .map(change => ({ ...change, echo: this.writeEcho(change) }));
      if (!changes.length) return;
      for (const change of changes) {
        // Only definition paths have queued work. This also cancels a deleted
        // or disabled definition that no longer appears in listTargets().
        this.coordinator.invalidatePath(change.path);
        if (change.oldPath) this.coordinator.invalidatePath(change.oldPath);
      }
      // A real edit always starts fresh, even when coalesced with disk confirmations.
      const depth = changes.reduce((min, change) => Math.min(min, change.echo ? change.echo.depth + 1 : 0), Infinity);
      if (!depth) this.resetWave();
      this.coordinator.requestChanges(changes, depth, Math.max(1, this.waveFiles));
    });
    this.unsubscribeConfig = this.dataSource.onViewConfigChanged((mutation) => {
      if (mutation.sourceInstanceId === this.sourceInstanceId) return;
      this.resetWave();
      if (mutation.dbPath) this.coordinator.requestPath(mutation.dbPath);
      else this.coordinator.requestAll();
    });
  }

  requestAll(): void {
    this.resetWave();
    this.coordinator.requestAll();
  }

  destroy(): void {
    this.unsubscribeData();
    this.unsubscribeConfig();
    this.coordinator.destroy();
  }

  private getTargets(): DatabaseSyncTarget[] {
    const entries = this.dataSource.getViewDefFiles();
    return entries
      .filter(({ config }) =>
        normalizeComputedSyncMode(config.computedSyncMode) === "automatic" &&
        config.schema.computedFields.length > 0 &&
        config.schema.computedFields.every(field => typeof field?.expression === "string") &&
        config.schema.columns.some((column) => column.type === "computed")
      )
      .map(({ file, config }) => ({ path: file.path, config }));
  }

  // Disk reconciliation can replay a successful write as an external change.
  // Match the exact committed revision, never a time window that could hide an edit.
  private writeEcho(change: DataChange): SyncChange["echo"] {
    if (change.kind !== "changed" || change.definitionChanged) return;
    const file = this.app.vault.getAbstractFileByPath(change.path);
    if (!(file instanceof TFile)) return;
    const written = this.lastWrites.get(file);
    if (!written) return;
    const record = this.dataSource.getRecordSnapshot(change.path);
    const stamp = `${file.stat.mtime}:${file.stat.size}`;
    if (written.path === change.path && (!written.stamp || written.stamp === stamp)
        && record?.file === file && sameDefinition(written.frontmatter, record.frontmatter)) {
      written.stamp = stamp;
      written.confirmed = true;
      return written;
    }
    this.lastWrites.delete(file);
  }

  private selectRows(target: DatabaseSyncTarget, changes: readonly SyncChange[]): ComputedSyncRequest {
    if (changes.some(change => change.path === target.path || change.oldPath === target.path)) return "database";
    const { computedFields, columns } = target.config.schema;
    const { sourceRuleTree, sourceRules } = target.config;
    const source = getSourceRuleTree(sourceRuleTree, sourceRules);
    const pathsChanged = changes.some(change => change.kind !== "changed");
    const linkedFields = computedFields.filter(def => def.expressionSyntax === "base"
      ? baseReadsOtherFiles(def.expression, pathsChanged) : /\bbacklinks\b/i.test(def.expression));
    const crossFile = sourceDependsOn(source, undefined, pathsChanged) || linkedFields.length > 0;
    // A dynamic field(selector) can read a rollup without naming its key.
    // A standalone rollup column need not trigger unrelated automatic writes.
    const rollups = new Set(columns.filter(col => col.type === "rollup").map(col => col.key));
    if (rollups.size && changes.some(change => change.echo?.database !== target.path || change.echo.rollupTarget)
        && readsRollup(target.config.schema, rollups)) return "database";

    const database = { ...target.config, baseThisFilePath: target.path };
    const paths = new Set<string>();
    for (const change of changes) {
      const own = change.echo?.database === target.path;
      // The first write can change note.keys() or hasProperty() on this row.
      const newProperty = own && change.echo?.addedProperty && computedFields.some(def =>
        def.expressionSyntax === "base" && baseReadsProperty(def.expression, []));
      if (!crossFile && (change.kind === "deleted" || (own && !newProperty))) continue;
      // A second database sharing the row need only react if it can read
      // the written fields. In particular, don't redraw a random input when
      // the consumer writes back its own independent output.
      const keys = change.echo?.keys;
      const readers = own && !newProperty ? linkedFields : computedFields;
      if (keys && !sourceDependsOn(source, keys) && !readers.some(def =>
        typeof def.expression !== "string" || hasDynamicField(def.expression)
        || (def.expressionSyntax === "base" ? baseReadsProperty(def.expression, keys) : keys.some(key => def.expression.includes(key)))
        || ComputedFieldEngine.extractDependencies(def.expression, columns).some(key => keys.includes(key))
      )) continue;
      if (crossFile) return "database";
      const record = this.dataSource.getRecordSnapshot(change.path);
      if (record && this.dataSource.matchesRecordForDatabase(record, database)) paths.add(change.path);
    }
    // Date and random functions can change even when the stored row has not changed.
    if (paths.size) {
      const engine = new ComputedFieldEngine([], columns);
      if (computedFields.some(def => def.expressionSyntax === "base" || engine.readsClockOrRandom(def.expression))) {
        return "database";
      }
    }
    return paths;
  }

  private async syncDatabase(
    path: string, taskActive: () => boolean, rows: ComputedSyncRequest = "database", depth = 0,
  ): Promise<void> {
    const entries = this.dataSource.getViewDefFiles();
    const entry = entries.find((candidate) => candidate.file.path === path);
    if (!entry || normalizeComputedSyncMode(entry.config.computedSyncMode) !== "automatic") return;
    const valid = this.dataSource.definitionWriteGuard(path);
    const targetsValid = rollupWriteGuard(this.dataSource, entry.config.schema,
      id => entries.find(candidate => candidate.config.id === id)?.file);
    const shouldContinue = () => taskActive() && valid() && targetsValid();
    if (!shouldContinue()) return;
    const thisFile = entry.file;
    const state = this.dataSource.getDatabaseFileState(thisFile);
    if (state.kind !== "ready" || !completeSourceRules(state.frontmatter)) return;
    const database = this.cloneDatabaseConfig(entry.config);
    database.baseThisFilePath = entry.file.path;
    const computedColumns = database.schema.columns.filter(column => column.type === "computed");
    const storedKeys = new Set(computedColumns.map(getComputedStorageKey));
    const formulas = new Set(database.schema.computedFields
      .filter(field => typeof field.expression === "string" && field.expression.trim()).map(field => field.key));
    if (computedColumns.some(column => !formulas.has(getComputedStorageKey(column)))) return;
    const records: NoteRecord[] = rows === "database" ? this.dataSource.getRecordsForDatabase(database) : [];
    if (rows !== "database") {
      for (const rowPath of rows) {
        const record = this.dataSource.getRecordSnapshot(rowPath);
        if (record && this.dataSource.matchesRecordForDatabase(record, database)) records.push(record);
      }
    }
    if (!records.length) return;
    const derived = database.schema.columns.some(column => column.type === "rollup")
      ? buildRelationRollups({
          app: this.app,
          trackUnmatchedTargets: true,
          sourceRecords: records,
          sourceDatabase: database,
          databases: entries.map(candidate => ({ ...candidate.config, baseThisFilePath: candidate.file.path })),
          getRecordsForDatabase: target => this.dataSource.getRecordsForDatabase(target),
        })
      : undefined;

    // TFile.path is mutable. Pin paths before the first asynchronous yield.
    const paths = records.map(record => record.file.path);
    const evaluate = createComputedEvaluator(database.schema.computedFields, database.schema.columns);
    const now = this.waveTime ??= Date.now();
    // Long runs with no changed values otherwise have no await at all.
    let firstFailure: Error | undefined;
    let sliceStart = performance.now();
    for (const [index, record] of records.entries()) {
      if (!shouldContinue()) return;
      if (performance.now() - sliceStart >= 12) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        if (!shouldContinue()) return;
        sliceStart = performance.now();
      }
      const rowPath = paths[index];
      if (record.file.path !== rowPath) continue;
      try {
        const computed = evaluate(
          record.frontmatter,
          {
            app: this.app,
            file: record.file,
            thisFile,
            thisFrontmatter: state.frontmatter,
            storedKeys, now,
            draws: () => {
              const key = path + "\0" + rowPath;
              const draws = this.draws.get(key) ?? new Map<string, number[]>();
              this.draws.set(key, draws);
              return draws;
            },
            derivedValues: derived?.valuesByPath.get(record.file.path),
          }
        );
        const updates: Record<string, unknown> = {};
        for (const column of computedColumns) {
          const key = getComputedStorageKey(column);
          const next = computed[key] == null ? "" : computed[key];
          if (safeString(record.frontmatter[key]) !== safeString(next)) updates[key] = next;
        }
        if (Object.keys(updates).length === 0) continue;
        if (!shouldContinue()) return;
        const stamp = () => `${record.file.stat.mtime}:${record.file.stat.size}`;
        const before = stamp();
        let committed: Record<string, unknown> | undefined;
        await this.dataSource.mutateFrontmatter(record.file, fm => {
          // The definition and the row can arrive in separate sync events.
          // Never apply a cached calculation to different inputs under the host lock.
          assertWriteValid(() => this.app.vault.getAbstractFileByPath(rowPath) === record.file
            && sameDefinition(record.frontmatter, fm)
            && this.dataSource.matchesRecordForDatabase({ file: record.file, frontmatter: fm }, database)
            && Object.values(updates).every(value => typeof value !== "number" || Number.isFinite(value)));
          for (const [key, value] of Object.entries(updates)) fm[key] = value;
          committed = { ...fm };
        }, {
          sourceInstanceId: this.sourceInstanceId,
          assertWritable: () => assertWriteValid(shouldContinue),
        });
        if (!committed) continue;
        const previous = this.lastWrites.get(record.file);
        const revisited = previous?.wave === this.wave;
        if (!revisited) this.waveFiles++;
        // Several databases may write different fields before a single
        // disk confirmation. Keep every key needed by downstream formulas.
        const keys = Object.keys(updates);
        if (revisited && !previous.confirmed) {
          for (const key of previous.keys) if (!keys.includes(key)) keys.push(key);
        }
        // File stats can arrive after processFrontMatter resolves.
        const after = stamp();
        this.lastWrites.set(record.file, {
          addedProperty: keys.some(key => !Object.prototype.hasOwnProperty.call(record.frontmatter, key))
            || !!(revisited && !previous.confirmed && previous.addedProperty),
          database: path, depth, keys, wave: this.wave, rollupTarget: derived?.targetPaths.has(rowPath),
          path: rowPath, stamp: before === after ? undefined : after, frontmatter: committed,
        });
      } catch (error) {
        if (!shouldContinue()) return;
        // A locked file must not block independent records. Report once per batch.
        if (!(error instanceof WriteInvalidatedError)) firstFailure ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (firstFailure) throw firstFailure;
  }

  private cloneDatabaseConfig(config: DatabaseConfig): DatabaseConfig {
    return JSON.parse(JSON.stringify(config)) as DatabaseConfig;
  }
}
