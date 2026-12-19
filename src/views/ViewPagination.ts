import type { RowData, ViewConfig } from "../data/types";
import { t } from "../i18n";
import type { DatabaseViewState } from "./ViewStateStore";

type PageRow = RowData | { filePath: string; row?: RowData };

function pathOf(row: PageRow): string {
  return "filePath" in row ? row.filePath : row.file.path;
}

/** Transient, scoped to one host. Only pageSize belongs in the view definition. */
export class ViewPagination {
  private key = "";
  private size = 0;
  private limit = 0;
  private revealed?: { readonly path: string };
  private trackGroupSelection = false;
  private readonly loaded = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly groups: { field: string; key: string; rows: PageRow[]; count: number }[] = [];
  private refresh?: () => void;

  begin(config: ViewConfig, state: DatabaseViewState, source: string, viewIndex: number,
        revealPath: string | undefined, refresh: () => void, hasSelection = false): void {
    this.size = config.pageSize ?? 0;
    // A group can hide selected records even when batch loading is off.
    this.trackGroupSelection = !this.size && hasSelection && (config.viewType === "board"
      || (!!state.groupByField && ["table", "list", "gallery"].includes(config.viewType || "table")));
    const key = this.size ? JSON.stringify([
      source, config.id, viewIndex, config.viewType, this.size,
      config.viewSourceRulesEnabled, config.sourceRuleTree, config.sourceRules, config.sourceLogic,
      state.searchText, state.statusFilter, state.filters, state.filterLogic, state.sortColumn,
      state.sortDirection, state.sortRules, state.groupByField, config.boardGroupField, config.boardSubgroupField,
      config.calendarScale, config.calendarMonth, config.calendarWeekStart, config.calendarDay,
      config.calendarStartHour, config.calendarEndHour,
      // Timeline arrows move the viewport over the same events. Keep the target loaded.
      config.timelineScale,
    ]) : "";
    if (key !== this.key) {
      this.limit = this.size;
      this.revealed = undefined;
      this.key = key;
    }
    // Keep a just-created record or a search destination reachable without
    // mounting every row preceding it in a large result.
    if (revealPath) this.reveal(revealPath);
    this.refresh = refresh;
    this.restart();
  }

  reveal(path: string): void {
    if (this.enabled) this.revealed = { path };
  }

  restart(): void {
    this.groups.length = 0;
    this.loaded.clear();
    this.seen.clear();
  }

  get enabled(): boolean { return this.size > 0; }
  get hasMore(): boolean { return this.loaded.size < this.seen.size; }

  /** Called in display order, after group limits and calendar range selection.
   *  Multi-value groups and multi-day events share a single slot per file. */
  take<T extends PageRow>(rows: T[], group?: { field: string; key: string; rows: T[] }): T[] {
    if (!this.enabled) {
      if (this.trackGroupSelection) for (const row of rows) this.loaded.add(pathOf(row));
      return rows;
    }
    if (group && rows.length && !this.hasMore) this.groups.push({ ...group, count: rows.length });
    return rows.filter(row => {
      const path = pathOf(row);
      if (!this.seen.has(path)) {
        this.seen.add(path);
        // TFile.path follows a rename while the user edits a newly created row.
        const reveal = path === this.revealed?.path;
        if (reveal) this.revealed = "file" in row ? row.file : row.row?.file ?? this.revealed;
        // Keep consecutive Tab-created rows in the loaded prefix.
        if (reveal && this.seen.size === this.limit + 1) this.limit++;
        if (this.seen.size <= this.limit || reveal) this.loaded.add(path);
      }
      return this.loaded.has(path);
    });
  }

  includes(path: string): boolean { return !this.enabled || this.loaded.has(path); }

  canSelect(path: string): boolean {
    return (!this.enabled && !this.trackGroupSelection) || this.loaded.has(path);
  }

  // Multiple columns can share a subgroup, and a file may occur in several
  // groups. Recount the loaded prefix by identity instead of adding row counts.
  adjustGroupLimit(field: string, key: string, count: number): void {
    if (!this.enabled) return;
    const prefix = new Set<string>();
    for (const group of this.groups) {
      const changed = group.field === field && group.key === key;
      const end = changed ? Math.min(count, group.rows.length) : group.count;
      for (let i = 0; i < end; i++) {
        const path = pathOf(group.rows[i]);
        if (i < group.count && !this.loaded.has(path)) break;
        prefix.add(path);
      }
    }
    this.limit = Math.max(this.size, prefix.size);
  }

  loadMore(): string | undefined {
    if (!this.hasMore) return;
    // A revealed event may already occupy a slot in the next batch.
    let firstNewPath: string | undefined;
    let remaining = this.size;
    let index = 0;
    for (const path of this.seen) {
      index++;
      if (this.loaded.has(path)) continue;
      firstNewPath ??= path;
      if (--remaining === 0) break;
    }
    this.limit = index;
    this.refresh?.();
    return firstNewPath;
  }

  renderFooter(parent: HTMLElement): void {
    if (this.hasMore) renderLoadMore(parent, this.loaded.size, this.seen.size, () => this.loadMore());
  }
}

export function renderLoadMore(parent: HTMLElement, shown: number, total: number, load: () => void): HTMLElement {
  const footer = parent.createDiv({ cls: "db-view-page" });
  const progress = t("pagination.progress", { shown, total });
  const button = footer.createEl("button", {
    cls: "db-page-more",
    attr: { type: "button", title: progress, "aria-label": `${t("pagination.more")} · ${progress}` },
  });
  button.createSpan({ text: t("pagination.more") });
  button.createSpan({ cls: "db-page-count", text: `${shown} / ${total}` });
  button.onclick = () => {
    if (footer.isConnected) load();
  };
  return footer;
}
