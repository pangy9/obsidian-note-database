import type { ViewPagination } from "./ViewPagination";
import { App, Menu } from "obsidian";
import { ColumnDef, CreateEntryPosition, RowCreateContext, RowData, ViewConfig } from "../data/types";
import { isExplicitlySorted } from "../data/ManualOrder";
import { formatGroupKeyDisplay, isComputedGroupField, resolveGroupCreateDefaults } from "../data/GroupDisplay";
import { renderGroupLabel } from "./GroupLabelRenderer";
import { t } from "../i18n";
import { DragDropFeedbackState, resolveDropPlacement } from "./DragDropFeedback";
import { renderMobileMoveIcon } from "./MobileMoveIcon";
import { renderPropertyTypeIcon } from "./PropertyTypeIcon";
import {
  getFrozenTableLayout,
  getTableColumnStyle,
  getTableLayout,
  getTableMinWidth as calculateTableMinWidth,
  type FrozenTableLayout,
} from "./TableLayout";
import { TableRowWindow } from "./TableRowWindow";
import { getSyncedFrozenLayout } from "./TableColumnLayoutSync";
import { bindGroupToggle, groupCountText, renderGroupCount, renderGroupExpandControls } from "./GroupExpandControls";
import { type GroupCollapse, getGroupVisibleCount } from "../data/GroupVisibility";
import { promptMoveToPosition } from "./modals/MoveToPositionModal";
import { getMovePositionNeighbors, getMoveTargetNeighbors } from "../data/MovePosition";
import { startMobileRecordTargetMode } from "./MobileRecordTargetMode";
import { setRecordReorderContext } from "./RecordReorderContext";
import { getRecordReorderLabel } from "./RecordReorderLabel";

const ROW_MIME = "application/x-note-database-row";
const ROW_FROM_GROUP_MIME = "application/x-note-database-row-from-group";

export interface TableGroup {
  key: string;
  rows: RowData[];
  count: number;
}

export interface TableRendererActions {
  page?: ViewPagination;
  getVisibleColumns(config: ViewConfig, rows: RowData[]): ColumnDef[];
  isRowSelected(row: RowData): boolean;
  toggleRowSelected(row: RowData, selected: boolean, event?: MouseEvent): void;
  areAllRowsSelected(rows: RowData[]): boolean;
  toggleRowsSelected(rows: RowData[], selected: boolean): void;
  onRowsMounted?(): void;
  setupColumnHeader(th: HTMLElement, col: ColumnDef): void;
  setupRow(tr: HTMLElement, row: RowData, context?: RowCreateContext): void;
  renderCell(td: HTMLElement, row: RowData, col: ColumnDef): void;
  renderRecordIcon?(parent: HTMLElement, row: RowData, config: ViewConfig, compact?: boolean): HTMLElement | null;
  renderGroupSummaries?(parent: HTMLElement, rows: RowData[], config: ViewConfig): void;
  applyConditionalFormat?(element: HTMLElement, row: RowData, config: ViewConfig, targetField?: string): void;
  setupFillHandle?(td: HTMLElement, row: RowData, col: ColumnDef): void;
  moveRowToPosition?(movedPath: string, beforePath?: string, afterPath?: string): void;
  moveRowsToGroup?(row: RowData, field: string, fromGroupKey: string, toGroupKey: string): void | Promise<void>;
  moveRowToGroupAndPosition?(
    row: RowData,
    field: string,
    fromGroupKey: string,
    toGroupKey: string,
    beforePath?: string,
    afterPath?: string
  ): void | Promise<void>;
  createEntry(defaults?: Record<string, unknown>, position?: CreateEntryPosition): void;
  groupCollapse: GroupCollapse;
  expandGroup?(field: string, key: string, count: number): void;
  /** When true, the "+ 新建" row is not rendered */
  readonly hideCreateEntry?: boolean;
  /** When true, row-level data mutation controls are not rendered */
  readonly isReadOnly?: boolean;
}

export class TableRenderer {
  private rowWindow?: TableRowWindow;

  get windowed(): boolean { return !!this.rowWindow; }

  releaseRows(): void {
    this.rowWindow?.dispose();
    this.rowWindow = undefined;
    this.rowByPath.clear();
  }

  ensureRowPath(path: string): void {
    this.rowWindow?.ensure(path);
  }

  /** Full ordered result for a windowed table, or just one group body. */
  windowPaths(body?: Element): string[] | undefined {
    return this.rowWindow?.paths(body);
  }

  windowSelectionRows(): RowData[] | undefined {
    return this.windowPaths()?.flatMap(path => this.rowByPath.get(path) ?? []);
  }

  /** Immutable optimistic edits and rollbacks replace the row object. */
  updateRow(row: RowData): void {
    if (this.rowByPath.has(row.file.path)) this.rowByPath.set(row.file.path, row);
  }

  private rowByPath = new Map<string, RowData>();
  private draggingPath: string | undefined;
  private rowDropFeedback = new DragDropFeedbackState();
  private stopMobileTargetMode?: () => void;

  constructor(private app: App, private actions: TableRendererActions) {}

  renderTable(container: HTMLElement, config: ViewConfig, rows: RowData[]): void {
    this.clearTable(container);
    this.rowByPath = new Map(rows.map((row) => [row.file.path, row]));

    const visibleColumns = this.actions.getVisibleColumns(config, rows);
    const tableWrap = container.createDiv({ cls: "db-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "db-table" });
    table.toggleClass("is-create-entry-hidden", Boolean(this.actions.hideCreateEntry));
    const availableWidth = this.getAvailableTableWidth(tableWrap);
    this.applyTableWidth(table, config, visibleColumns, availableWidth);
    this.renderColgroup(table, config, visibleColumns, availableWidth);
    const frozenLayout = this.getFrozenTableLayout(config, visibleColumns, availableWidth);
    const displayed = this.actions.page?.take(rows) ?? rows;
    this.renderHeader(table, config, visibleColumns, displayed, frozenLayout);
    const tbody = table.createEl("tbody");
    this.renderRows(container, tbody, config, displayed, visibleColumns, undefined, undefined, undefined, frozenLayout, rows);
    if (!this.actions.hideCreateEntry) {
      this.renderNewRow(tbody, visibleColumns.length + this.getUtilityColumnCount(config), undefined, rows);
    }
    this.rowWindow?.connect();
  }

  renderGroupedTable(
    containerEl: HTMLElement,
    config: ViewConfig,
    rows: RowData[],
    groups: TableGroup[],
    groupField?: string
  ): void {
    this.actions.groupCollapse.capture(groupField, rows.length ? groups : []);
    this.clearTable(containerEl);
    this.rowByPath = new Map(rows.map((row) => [row.file.path, row]));

    if (rows.length === 0) {
      containerEl.createDiv({
        cls: "db-empty",
        text: t("common.noMatchingData"),
      });
      return;
    }

    const container = containerEl.createDiv({ cls: "db-grouped-table" });
    const visibleColumns = this.actions.getVisibleColumns(config, rows);
    const tableMinWidth = this.getTableMinWidth(config, visibleColumns);

    for (const group of groups) {
      const groupHeader = container.createDiv({
        cls: "db-group-header",
        attr: {
          "data-note-database-group-key": group.key,
        },
      });
      if (groupField) this.setupGroupDropTarget(groupHeader, groupField, group.key);
      groupHeader.style.minWidth = `${tableMinWidth}px`;
      const collapsed = Boolean(groupField && this.actions.groupCollapse.isCollapsed(groupField, group.key));
      groupHeader.toggleClass("is-collapsed", collapsed);
      // label + 计数 + 汇总 items 同层横向 sticky（header 自身被 flex 拉伸满宽，
      // sticky 位移余量为 0 钉不住）：横向滚动时整组信息与冻结列一起留在视口。
      const stickyInfo = groupHeader.createSpan({ cls: "db-group-header-sticky" });
      const label = stickyInfo.createSpan({ cls: "db-group-header-label" });
      if (groupField) {
        const toggle = label.createEl("button", {
          cls: `db-group-collapse-toggle${collapsed ? " is-collapsed" : ""}`,
          attr: { type: "button", "aria-label": collapsed ? t("group.expand") : t("group.collapse") },
        });
        toggle.createSpan({ cls: "db-collapse-triangle" });
        bindGroupToggle(toggle, this.actions.groupCollapse, groupField, group.key, collapsed);
      }
      renderGroupLabel(label, config, groupField, group.key, "db-group-title-text");
      const count = groupField ? getGroupVisibleCount(config, groupField, group.key, group.rows.length) : group.rows.length;
      const candidates = collapsed ? [] : group.rows.slice(0, count);
      const displayed = this.actions.page?.take(candidates, groupField
        ? { field: groupField, key: group.key, rows: group.rows } : undefined) ?? candidates;
      renderGroupCount(label, "db-group-count", config, displayed.length, group.count);
      if (displayed.length) this.actions.renderGroupSummaries?.(stickyInfo, displayed, config);

      if (collapsed) continue;

      const tableWrap = container.createDiv({ cls: "db-table-wrap" });
      tableWrap.setAttr("data-note-database-group-key", group.key);
      if (groupField) this.setupGroupDropTarget(tableWrap, groupField, group.key);
      const table = tableWrap.createEl("table", { cls: "db-table" });
      table.toggleClass("is-create-entry-hidden", Boolean(this.actions.hideCreateEntry));
      const availableWidth = this.getAvailableTableWidth(tableWrap);
      this.applyTableWidth(table, config, visibleColumns, availableWidth);
      tableWrap.style.minWidth = `${this.getTableWidth(config, visibleColumns, availableWidth)}px`;
      this.renderColgroup(table, config, visibleColumns, availableWidth);
      const frozenLayout = this.getFrozenTableLayout(config, visibleColumns, availableWidth);
      this.renderHeader(table, config, visibleColumns, displayed, frozenLayout);
      const tbody = table.createEl("tbody");
      if (groupField) this.setupGroupDropTarget(tbody, groupField, group.key);
      this.renderRows(containerEl, tbody, config, displayed, visibleColumns, groupField, group.key, groups, frozenLayout,
        this.actions.page?.enabled ? group.rows : candidates);
      if (!this.actions.hideCreateEntry) {
        const computedGroup = Boolean(groupField) && isComputedGroupField(config, groupField);
        const defaults = (!computedGroup && groupField) ? this.getGroupDefaults(config, groupField, group.key) : undefined;
        this.renderNewRow(tbody, visibleColumns.length + this.getUtilityColumnCount(config), defaults, group.rows, computedGroup);
      }
      if (groupField) renderGroupExpandControls(tableWrap, config, groupField, group.key, group.rows.length, this.actions);
    }
    this.rowWindow?.connect();
  }

  /**
   * Replace only changed rows in an ungrouped table. The caller must already
   * have rebuilt the row pipeline; this method refuses the patch unless the
   * rendered path order and visible column schema are unchanged.
   */
  patchUngroupedRows(
    container: HTMLElement,
    config: ViewConfig,
    rows: RowData[],
    changedPaths: ReadonlySet<string>
  ): boolean {
    if (this.windowed) return false;
    const table = container.querySelector<HTMLElement>(":scope > .db-table-wrap > table.db-table");
    const tbody = table?.querySelector<HTMLElement>(":scope > tbody");
    if (!table || !tbody) return false;

    const renderedRows = Array.from(
      tbody.querySelectorAll<HTMLElement>(":scope > tr[data-note-database-row-path]")
    );
    const renderedPaths = renderedRows.map((row) => row.getAttribute("data-note-database-row-path") || "");
    const nextPaths = rows.map((row) => row.file.path);
    if (renderedPaths.length !== nextPaths.length ||
        renderedPaths.some((path, index) => path !== nextPaths[index])) {
      return false;
    }

    const visibleColumns = this.actions.getVisibleColumns(config, rows);
    const renderedColumnKeys = Array.from(
      table.querySelectorAll<HTMLElement>(":scope > thead [data-note-database-column-key]")
    ).map((header) => header.getAttribute("data-note-database-column-key") || "");
    if (renderedColumnKeys.length !== visibleColumns.length ||
        renderedColumnKeys.some((key, index) => key !== visibleColumns[index]?.key)) {
      return false;
    }

    this.rowByPath = new Map(rows.map((row) => [row.file.path, row]));
    const frozenLayout = this.getFrozenTableLayout(config, visibleColumns, this.getAvailableTableWidth(table.closest<HTMLElement>(".db-table-wrap")!));
    const rowByPath = this.rowByPath;
    for (const oldRow of renderedRows) {
      const path = oldRow.getAttribute("data-note-database-row-path") || "";
      if (!changedPaths.has(path)) continue;
      const row = rowByPath.get(path);
      if (!row) return false;
      const replacement = this.renderRow(tbody, config, row, rows, visibleColumns, undefined, undefined, undefined, frozenLayout);
      oldRow.replaceWith(replacement);
    }
    return true;
  }

  /**
   * Replace only changed rows in a grouped table. Group headers, counts,
   * collapsed state, visible row order, and column schemas must all still
   * match. Any structural change falls back to the normal full render.
   */
  patchGroupedRows(
    container: HTMLElement,
    config: ViewConfig,
    rows: RowData[],
    groups: TableGroup[],
    groupField: string,
    changedPaths: ReadonlySet<string>
  ): boolean {
    if (this.windowed) return false;
    const grouped = container.querySelector<HTMLElement>(":scope > .db-grouped-table");
    if (!grouped) return false;
    // Group summaries depend on the displayed rows. Until their DOM has a
    // dedicated patch path, prefer the normal grouped render over stale totals.
    if (config.summaryRules && config.summaryRules.length > 0) return false;

    const renderedHeaders = Array.from(
      grouped.querySelectorAll<HTMLElement>(":scope > .db-group-header")
    );
    if (renderedHeaders.length !== groups.length) return false;

    const visibleColumns = this.actions.getVisibleColumns(config, rows);
    const renderedRowsByGroup: Array<{
      tbody: HTMLElement;
      renderedRows: HTMLElement[];
      group: TableGroup;
      visibleRows: RowData[];
      frozenLayout: FrozenTableLayout;
    }> = [];

    const collapsedKeys = new Set(config.collapsedGroups?.[groupField]);
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const header = renderedHeaders[index];
      if (header.getAttribute("data-note-database-group-key") !== group.key) return false;

      const collapsed = collapsedKeys.has(group.key);
      const visibleCount = collapsed ? 0 : getGroupVisibleCount(config, groupField, group.key, group.rows.length);
      if (header.querySelector<HTMLElement>(".db-group-count")?.textContent !== groupCountText(config, visibleCount, group.count)) return false;
      if (header.classList.contains("is-collapsed") !== collapsed) return false;
      if (collapsed) continue;

      const tableWrap = header.nextElementSibling as HTMLElement | null;
      if (!tableWrap?.classList.contains("db-table-wrap") ||
          tableWrap.getAttribute("data-note-database-group-key") !== group.key) {
        return false;
      }
      const table = tableWrap.querySelector<HTMLElement>(":scope > table.db-table");
      const tbody = table?.querySelector<HTMLElement>(":scope > tbody");
      if (!table || !tbody) return false;

      const renderedColumnKeys = Array.from(
        table.querySelectorAll<HTMLElement>(":scope > thead [data-note-database-column-key]")
      ).map((headerEl) => headerEl.getAttribute("data-note-database-column-key") || "");
      if (renderedColumnKeys.length !== visibleColumns.length ||
          renderedColumnKeys.some((key, columnIndex) => key !== visibleColumns[columnIndex]?.key)) {
        return false;
      }

      const visibleRows = group.rows.slice(0, visibleCount);
      const renderedRows = Array.from(
        tbody.querySelectorAll<HTMLElement>(":scope > tr[data-note-database-row-path]")
      );
      const renderedPaths = renderedRows.map((rowEl) =>
        rowEl.getAttribute("data-note-database-row-path") || ""
      );
      const nextPaths = visibleRows.map((row) => row.file.path);
      if (renderedPaths.length !== nextPaths.length ||
          renderedPaths.some((path, rowIndex) => path !== nextPaths[rowIndex])) {
        return false;
      }
      renderedRowsByGroup.push({
        tbody,
        renderedRows,
        group,
        visibleRows,
        frozenLayout: this.getFrozenTableLayout(config, visibleColumns, this.getAvailableTableWidth(tableWrap)),
      });
    }

    this.rowByPath = new Map(rows.map((row) => [row.file.path, row]));
    for (const { tbody, renderedRows, group, visibleRows, frozenLayout } of renderedRowsByGroup) {
      for (const oldRow of renderedRows) {
        const path = oldRow.getAttribute("data-note-database-row-path") || "";
        if (!changedPaths.has(path)) continue;
        const row = this.rowByPath.get(path);
        if (!row) return false;
        const replacement = this.renderRow(
          tbody,
          config,
          row,
          visibleRows,
          visibleColumns,
          groupField,
          group.key,
          groups,
          frozenLayout,
        );
        oldRow.replaceWith(replacement);
      }
    }
    return true;
  }

  private clearTable(container: HTMLElement): void {
    this.releaseRows();
    this.stopMobileTargetMode?.();
    this.stopMobileTargetMode = undefined;
    this.rowDropFeedback.clear();
    container.querySelectorAll(".db-table-wrap, .db-grouped-table, .db-empty").forEach((el) => el.remove());
  }

  private renderColgroup(table: HTMLElement, config: ViewConfig, columns: ColumnDef[], availableWidth = 0): void {
    const colgroup = table.createEl("colgroup");
    const renderedWidths = this.getRenderedColumnWidths(config, columns, availableWidth);
    if (!this.actions.isReadOnly) {
      const selectionCol = colgroup.createEl("col");
      const selectionWidth = this.getSelectionColumnWidth();
      selectionCol.addClass("db-select-colgroup");
      selectionCol.setAttr("width", String(selectionWidth));
      selectionCol.style.width = `${selectionWidth}px`;
    }
    if (this.shouldRenderRecordIcon(config)) {
      const iconCol = colgroup.createEl("col");
      const iconWidth = this.getRecordIconColumnWidth();
      iconCol.addClass("db-record-icon-colgroup");
      iconCol.setAttr("width", String(iconWidth));
      iconCol.style.width = `${iconWidth}px`;
    }
    columns.forEach((col, index) => {
      const colEl = colgroup.createEl("col");
      colEl.setAttr("data-note-database-column-key", col.key);
      const style = getTableColumnStyle(renderedWidths[index], index, columns.length);
      if (style.width) colEl.style.width = style.width;
      if (style.minWidth) colEl.style.minWidth = style.minWidth;
    });
  }

  private getFrozenTableLayout(config: ViewConfig, columns: ColumnDef[], availableWidth = 0): FrozenTableLayout {
    return getFrozenTableLayout(
      this.actions.isReadOnly ? 0 : this.getSelectionColumnWidth(),
      this.shouldRenderRecordIcon(config) ? this.getRecordIconColumnWidth() : 0,
      this.getRenderedColumnWidths(config, columns, availableWidth),
      config.frozenColumnCount,
    );
  }

  private applyFrozenCellStyle(cell: HTMLElement, left: number, boundary: boolean): void {
    cell.addClass("db-frozen-cell");
    cell.style.left = `${left}px`;
    cell.toggleClass("db-frozen-boundary", boundary);
  }

  private getTableMinWidth(config: ViewConfig, columns: ColumnDef[]): number {
    return calculateTableMinWidth(this.getUtilityColumnsWidth(config), columns.map((col) => this.getColumnWidth(config, col)));
  }

  private getTableWidth(config: ViewConfig, columns: ColumnDef[], availableWidth = 0): number {
    return getTableLayout(this.getUtilityColumnsWidth(config), columns.map((col) => this.getColumnWidth(config, col)), availableWidth).tableWidth;
  }

  private applyTableWidth(table: HTMLElement, config: ViewConfig, columns: ColumnDef[], availableWidth = 0): void {
    const width = this.getTableWidth(config, columns, availableWidth);
    table.style.minWidth = `${width}px`;
    table.style.width = `${width}px`;
  }

  private getRenderedColumnWidths(config: ViewConfig, columns: ColumnDef[], availableWidth = 0): number[] {
    return getTableLayout(this.getUtilityColumnsWidth(config), columns.map((col) => this.getColumnWidth(config, col)), availableWidth).columnWidths;
  }

  private getColumnWidth(config: ViewConfig, col: ColumnDef): number {
    return config.columnWidths?.[col.key] || col.width || config.defaultColumnWidth || 150;
  }

  private getSelectionColumnWidth(): number {
    return this.isPhoneLayout() ? 48 : 40;
  }

  private getRecordIconColumnWidth(): number {
    return 28;
  }

  private shouldRenderRecordIcon(config: ViewConfig): boolean {
    return config.showRecordIcon === true && typeof this.actions.renderRecordIcon === "function";
  }

  private getUtilityColumnsWidth(config: ViewConfig): number {
    return (this.actions.isReadOnly ? 0 : this.getSelectionColumnWidth())
      + (this.shouldRenderRecordIcon(config) ? this.getRecordIconColumnWidth() : 0);
  }

  private getUtilityColumnCount(config: ViewConfig): number {
    return (this.actions.isReadOnly ? 0 : 1) + (this.shouldRenderRecordIcon(config) ? 1 : 0);
  }

  private getAvailableTableWidth(tableWrap: HTMLElement): number {
    const parent = tableWrap.parentElement;
    if (!parent) return 0;
    const cs = getComputedStyle(parent);
    const paddingLeft = parseFloat(cs.paddingLeft) || 0;
    const paddingRight = parseFloat(cs.paddingRight) || 0;
    return Math.max(0, Math.floor(parent.getBoundingClientRect().width - paddingLeft - paddingRight));
  }

  private renderHeader(
    table: HTMLElement,
    config: ViewConfig,
    columns: ColumnDef[],
    rows: RowData[],
    frozenLayout: FrozenTableLayout,
  ): void {
    const thead = table.createEl("thead");
    const headerRow = thead.createEl("tr");
    if (!this.actions.isReadOnly) {
      const selectTh = headerRow.createEl("th", { cls: "db-select-col" });
      // 工具列常驻钉住但不画冻结边界：未冻结数据列时 checkbox 列右侧的加粗
      // 分隔线是噪音；边界只画在「最后一个被冻结的数据列」上。
      this.applyFrozenCellStyle(selectTh, 0, false);
      const selectInner = selectTh.createDiv({ cls: "db-select-inner" });
      const selectAll = selectInner.createEl("input", { attr: { type: "checkbox" } });
      selectAll.disabled = !rows.length;
      selectAll.checked = this.actions.areAllRowsSelected(rows);
      selectAll.onchange = () => {
        this.actions.toggleRowsSelected(rows, selectAll.checked);
      };
    }
    if (this.shouldRenderRecordIcon(config)) {
      const iconTh = headerRow.createEl("th", {
        cls: "db-record-icon-col",
        attr: { "aria-label": t("recordIcon.icons"), title: t("recordIcon.icons") },
      });
      if (frozenLayout.iconOffset !== undefined) this.applyFrozenCellStyle(iconTh, frozenLayout.iconOffset, false);
    }
    for (const [index, col] of columns.entries()) {
      const th = headerRow.createEl("th");
      th.setAttr("data-note-database-column-key", col.key);
      th.toggleClass("is-narrow", this.isHeaderNarrow(config, col));
      const content = th.createDiv({ cls: "db-th-content" });
      renderPropertyTypeIcon(content, col);
      content.createSpan({ cls: "db-th-label", text: col.label || col.key, attr: { title: col.label || col.key } });
      const sort = this.getColumnSortState(config, col);
      if (sort) {
        const arrow = sort.direction === "asc" ? "▲" : "▼";
        const suffix = sort.total > 1 ? String(sort.index + 1) : "";
        content.createSpan({ text: `${arrow}${suffix}`, cls: "sort-indicator" });
      }
      if (index < frozenLayout.frozenCount) {
        this.applyFrozenCellStyle(th, frozenLayout.dataOffsets[index], index === frozenLayout.frozenCount - 1);
      }
      this.actions.setupColumnHeader(th, col);
    }
  }

  private getColumnSortState(config: ViewConfig, col: ColumnDef): { direction: "asc" | "desc"; index: number; total: number } | null {
    const rules = (config.sortRules || []).filter((rule) => rule.field && rule.direction);
    const index = rules.findIndex((rule) => rule.field === col.key);
    if (index >= 0) return { direction: rules[index].direction, index, total: rules.length };
    if (rules.length === 0 && config.sortColumn === col.key) {
      return { direction: config.sortDirection || "asc", index: 0, total: 1 };
    }
    return null;
  }

  private isHeaderNarrow(config: ViewConfig, col: ColumnDef): boolean {
    const width = this.getColumnWidth(config, col);
    const labelLength = (col.label || col.key).length;
    return width < Math.min(180, Math.max(96, labelLength * 7 + 54));
  }

  private renderRows(
    container: HTMLElement,
    tbody: HTMLElement,
    config: ViewConfig,
    rows: RowData[],
    columns: ColumnDef[],
    groupField?: string,
    groupKey?: string,
    groups?: TableGroup[],
    frozenLayout?: FrozenTableLayout,
    allRows: RowData[] = rows,
  ): void {
    const win = container.ownerDocument.defaultView;
    if (this.rowByPath.size < 200 || !win || typeof win.ResizeObserver !== "function") {
      for (const row of rows) {
        this.renderRow(tbody, config, row, allRows, columns, groupField, groupKey, groups, frozenLayout);
      }
      return;
    }
    this.rowWindow ??= new TableRowWindow(container, win, () => this.actions.onRowsMounted?.());
    if (rows.length) {
      this.renderRow(tbody, config, rows[0], allRows, columns, groupField, groupKey, groups, frozenLayout);
    }
    this.rowWindow.addBody(tbody, rows.map(row => row.file.path), (path, before) => {
      const latest = this.rowByPath.get(path);
      if (!latest || latest.file.path !== path) {
        // A rename can precede its debounced refresh. Never show a stale value.
        return tbody.insertBefore(tbody.ownerDocument.createElement("tr"), before);
      }
      return this.renderRow(tbody, config, latest, allRows, columns, groupField, groupKey, groups,
        getSyncedFrozenLayout(tbody) ?? frozenLayout, before);
    });
  }

  private renderRow(
    tbody: HTMLElement,
    config: ViewConfig,
    row: RowData,
    rows: RowData[],
    columns: ColumnDef[],
    groupField?: string,
    groupKey?: string,
    groups?: TableGroup[],
    frozenLayout?: FrozenTableLayout,
    anchor?: HTMLElement,
  ): HTMLElement {
    const tr = tbody.ownerDocument.createElement("tr");
    tr.setAttr("data-note-database-row-path", row.file.path);
    tbody.insertBefore(tr, anchor ?? null);
    this.actions.applyConditionalFormat?.(tr, row, config);
    if (groupField && groupKey != null) {
      tr.setAttr("data-note-database-group-field", groupField);
      tr.setAttr("data-note-database-group-key", groupKey);
    }
    setRecordReorderContext(tr, {
      visibleRows: rows,
      groups: groupField && groupKey != null ? [{ field: groupField, key: groupKey }] : undefined,
    });
    this.actions.setupRow(tr, row, {
      visibleRows: rows,
      groups: groupField && groupKey != null ? [{ field: groupField, key: groupKey }] : undefined,
    });
    if (!this.actions.isReadOnly) {
      const selectTd = tr.createEl("td", { cls: "db-select-col" });
      // 工具列常驻钉住但不画冻结边界（同 renderHeader：边界只属于最后一个冻结数据列）。
      if (frozenLayout) this.applyFrozenCellStyle(selectTd, 0, false);
      const selectInner = selectTd.createDiv({ cls: "db-select-inner" });
      // 拖拽手柄（左）与 checkbox（右）放入同一 flex 容器：先建手柄、再建 checkbox，
      // checkbox 用 margin-left:auto 贴右，使各行 checkbox 与表头 checkbox 上下对齐。
      this.setupRowDrag(selectInner, tr, row, rows, config, groupField, groupKey);
      if (this.isPhoneLayout() && (this.canManualReorder(config) || Boolean(groupField && groups?.length))) {
        this.renderMobileMoveButton(selectInner, config, row, rows, groupField, groupKey, groups);
      }
      const cb = selectInner.createEl("input", { attr: { type: "checkbox" } });
      cb.checked = this.actions.isRowSelected(row);
      cb.onclick = (event) => {
        event.stopPropagation();
        this.actions.toggleRowSelected(row, !this.actions.isRowSelected(row), event);
      };
    }
    if (this.shouldRenderRecordIcon(config)) {
      const iconTd = tr.createEl("td", { cls: "db-record-icon-col" });
      if (frozenLayout?.iconOffset !== undefined) this.applyFrozenCellStyle(iconTd, frozenLayout.iconOffset, false);
      const icon = this.actions.renderRecordIcon?.(iconTd, row, config, true);
      // Keep spreadsheet roving-tabindex authoritative: the gutter is clickable,
      // but must not become an extra Tab stop between real data cells.
      icon?.setAttr("tabindex", "-1");
    }
    for (const [index, col] of columns.entries()) {
      const td = tr.createEl("td", {
        attr: {
          "data-note-database-row-path": row.file.path,
          "data-note-database-column-key": col.key,
        },
      });
      if (frozenLayout && index < frozenLayout.frozenCount) {
        this.applyFrozenCellStyle(td, frozenLayout.dataOffsets[index], index === frozenLayout.frozenCount - 1);
      }
      this.actions.renderCell(td, row, col);
      this.actions.applyConditionalFormat?.(td, row, config, col.key);
      if (!this.actions.isReadOnly) this.actions.setupFillHandle?.(td, row, col);
    }
    return tr;
  }

  /** Phone layouts use a compact menu instead of HTML drag and drop. */
  private renderMobileMoveButton(
    parent: HTMLElement,
    config: ViewConfig,
    row: RowData,
    rows: RowData[],
    groupField?: string,
    groupKey?: string,
    groups?: TableGroup[]
  ): void {
    const button = parent.createEl("button", {
      cls: "db-table-mobile-move-btn",
      attr: { type: "button", title: t("mobile.moveCard"), "aria-label": t("mobile.moveCard") },
    });
    renderMobileMoveIcon(button);
    button.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const menu = new Menu();
      const reorderRows = groupField && groupKey != null
        ? groups?.find((group) => group.key === groupKey)?.rows || rows
        : rows;
      if (this.canManualReorder(config)) this.addMobilePositionItems(menu, row, reorderRows, button, config, groupField, groupKey, groups);
      if (groupField && groupKey != null && groups?.length && this.actions.moveRowToGroupAndPosition) {
        if (this.canManualReorder(config)) menu.addSeparator();
        for (const group of groups) {
          if (group.key === groupKey) continue;
          const groupLabel = formatGroupKeyDisplay(config, groupField, group.key);
          menu.addItem((item) => item
            .setTitle(`${t("mobile.moveTo")} ${groupLabel}`)
            .setIcon("folder-input")
            .onClick(() => {
              const paths = group.rows.map((candidate) => candidate.file.path).filter((path) => path !== row.file.path);
              void this.actions.moveRowToGroupAndPosition?.(
                row,
                groupField,
                groupKey,
                group.key,
                paths[paths.length - 1],
                undefined
              );
            }));
        }
      }
      menu.showAtMouseEvent(event);
    };
  }

  /** Add local rank movement actions shared by grouped and ungrouped table rows. */
  private addMobilePositionItems(
    menu: Menu, row: RowData, rows: RowData[], button: HTMLElement, config: ViewConfig,
    groupField?: string, groupKey?: string, groups?: TableGroup[]
  ): void {
    const paths = rows.map((candidate) => candidate.file.path);
    const index = paths.indexOf(row.file.path);
    const move = (targetIndex: number) => {
      const remaining = paths.filter((path) => path !== row.file.path);
      const boundedIndex = Math.max(0, Math.min(targetIndex, remaining.length));
      this.actions.moveRowToPosition?.(row.file.path, remaining[boundedIndex - 1], remaining[boundedIndex]);
    };
    menu.addItem((item) => item.setTitle(t("menu.moveUp")).setIcon("chevron-up").setDisabled(index <= 0).onClick(() => move(index - 1)));
    menu.addItem((item) => item.setTitle(t("menu.moveDown")).setIcon("chevron-down").setDisabled(index < 0 || index >= paths.length - 1).onClick(() => move(index + 1)));
    menu.addItem((item) => item.setTitle(t("mobile.moveTop")).setIcon("chevrons-up").setDisabled(index <= 0).onClick(() => move(0)));
    menu.addItem((item) => item.setTitle(t("mobile.moveBottom")).setIcon("chevrons-down").setDisabled(index < 0 || index >= paths.length - 1).onClick(() => move(paths.length - 1)));
    menu.addItem((item) => item.setTitle(t("mobile.moveToPosition")).setIcon("list-ordered")
      .setDisabled(index < 0 || paths.length <= 1).onClick(() => {
        void promptMoveToPosition(this.app, index + 1, rows.map((candidate) => getRecordReorderLabel(candidate, config))).then((position) => {
          if (position == null || position - 1 === index) return;
          const neighbors = getMovePositionNeighbors(paths, row.file.path, position);
          if (neighbors) this.actions.moveRowToPosition?.(row.file.path, neighbors.previousPath, neighbors.nextPath);
        });
      }));
    const root = button.closest<HTMLElement>(".db-grouped-table") || button.closest<HTMLElement>(".db-table-wrap");
    const canCrossGroup = Boolean(groupField && groupKey != null && groups?.length && this.actions.moveRowToGroupAndPosition
      && !isComputedGroupField(config, groupField));
    const targetRows = canCrossGroup ? groups!.flatMap((group) => group.rows) : rows;
    if (root && index >= 0 && targetRows.length > 1) menu.addItem((item) => item.setTitle(t("mobile.chooseTarget"))
      .setIcon("mouse-pointer-2").onClick(() => {
        this.stopMobileTargetMode?.();
        const labels = new Map(targetRows.map((candidate) => [candidate.file.path, getRecordReorderLabel(candidate, config)]));
        this.stopMobileTargetMode = startMobileRecordTargetMode({
          root,
          bannerHost: root.parentElement || root,
          movedPath: row.file.path,
          eligiblePaths: new Set(targetRows.map((candidate) => candidate.file.path)),
          labelForPath: (path) => labels.get(path) || path,
          onPlace: (targetPath, placement) => {
            const targetGroup = canCrossGroup ? groups?.find((group) => group.rows.some((candidate) => candidate.file.path === targetPath)) : undefined;
            const targetPaths = targetGroup ? targetGroup.rows.map((candidate) => candidate.file.path) : paths;
            const neighbors = getMoveTargetNeighbors(targetPaths, row.file.path, targetPath, placement);
            if (!neighbors) return;
            if (targetGroup && targetGroup.key !== groupKey && groupField && groupKey != null) {
              void this.actions.moveRowToGroupAndPosition?.(row, groupField, groupKey, targetGroup.key, neighbors.previousPath, neighbors.nextPath);
            } else {
              this.actions.moveRowToPosition?.(row.file.path, neighbors.previousPath, neighbors.nextPath);
            }
          },
        });
      }));
  }

  private renderNewRow(tbody: HTMLElement, colspan: number, defaults?: Record<string, unknown>, rows: RowData[] = [], computedGroup = false): void {
    const tr = tbody.createEl("tr", { cls: "db-new-row" });
    const td = tr.createEl("td", { attr: { colspan: String(Math.max(colspan, 1)) } });
    if (computedGroup) {
      td.createEl("button", { cls: "db-new-row-button is-disabled", text: t("group.computedCreateDisabled"), attr: { disabled: "true" } });
      return;
    }
    const btn = td.createEl("button", { cls: "db-new-row-button", text: `+ ${t("toolbar.new")}` });
    btn.onclick = () => this.createEntryNearEnd(defaults, rows);
  }

  private createEntryNearEnd(defaults: Record<string, unknown> | undefined, rows: RowData[]): void {
    this.actions.createEntry(defaults, this.getCreatePosition(rows));
  }

  private getCreatePosition(rows: RowData[]): CreateEntryPosition | undefined {
    const last = rows[rows.length - 1];
    return last ? { afterPath: last.file.path } : undefined;
  }

  private setupRowDrag(
    handleParent: HTMLElement | undefined,
    tr: HTMLElement,
    row: RowData,
    rows: RowData[],
    config: ViewConfig,
    groupField?: string,
    groupKey?: string
  ): void {
    const canMoveGroup = Boolean(groupField && groupKey != null && typeof this.actions.moveRowsToGroup === "function");
    const canReorder = this.canManualReorder(config);
    if (this.actions.isReadOnly || (!canMoveGroup && !canReorder)) return;
    if (this.isPhoneLayout()) return;
    if (!handleParent) return;

    const handle = handleParent.createEl("button", {
      cls: "db-table-row-drag-handle",
      text: "⋮⋮",
      attr: { type: "button", title: t("panel.dragToSort"), "aria-label": t("panel.dragToSort") },
    });
    handle.draggable = true;
    tr.addClass("is-manual-row-draggable");
    handle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    handle.addEventListener("dragstart", (event) => {
      event.stopPropagation();
      event.dataTransfer?.setData(ROW_MIME, row.file.path);
      event.dataTransfer?.setData("text/plain", row.file.path);
      if (groupKey != null) event.dataTransfer?.setData(ROW_FROM_GROUP_MIME, groupKey);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      // 以整行作为拖拽预览（参考列管理面板拖拽整项），避免只看到一个手柄在飞；
      // 在加 is-dragging 之前截取，保证预览是不透明的完整行。
      if (event.dataTransfer) {
        const rect = tr.getBoundingClientRect();
        event.dataTransfer.setDragImage(tr, event.clientX - rect.left, event.clientY - rect.top);
      }
      this.draggingPath = row.file.path;
      this.setRowDraggingMode(tr, true);
      tr.addClass("is-dragging");
    });

    handle.addEventListener("dragend", () => {
      this.draggingPath = undefined;
      this.setRowDraggingMode(tr, false);
      tr.removeClass("is-dragging");
      this.rowDropFeedback.clear();
    });

    if (!canReorder) return;

    tr.addEventListener("dragover", (event) => {
      const dragPath = this.draggingPath || event.dataTransfer?.getData(ROW_MIME);
      if (!dragPath || dragPath === row.file.path) return;
      if (!this.isRowDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      this.rowDropFeedback.update(tr, resolveDropPlacement(tr, event, "vertical"));
    });

    tr.addEventListener("dragleave", () => {
      this.rowDropFeedback.clearTarget(tr);
    });

    tr.addEventListener("drop", (event) => {
      if (!this.isRowDrag(event)) return;
      const dragPath = this.draggingPath || event.dataTransfer?.getData(ROW_MIME) || event.dataTransfer?.getData("text/plain");
      const draggedRow = dragPath ? this.rowByPath.get(dragPath) : undefined;
      if (!dragPath || dragPath === row.file.path || !draggedRow) return;
      event.preventDefault();
      event.stopPropagation();
      this.draggingPath = undefined;
      this.setRowDraggingMode(tr, false);

      const placement = this.rowDropFeedback.getPlacement(tr) || resolveDropPlacement(tr, event, "vertical");
      this.rowDropFeedback.clear();
      const isAfter = placement === "after";
      const position = this.getDropPosition(rows, dragPath, row.file.path, isAfter);
      void this.moveRowToDropPosition(draggedRow, dragPath, groupField, groupKey, event, position.beforePath, position.afterPath);
    });
  }

  private setupGroupDropTarget(target: HTMLElement, groupField: string, groupKey: string): void {
    if (this.actions.isReadOnly || !this.actions.moveRowsToGroup) return;
    target.addEventListener("dragover", (event) => {
      if (!this.isRowDrag(event)) return;
      event.preventDefault();
      this.setGroupDropTarget(target, true);
    });
    target.addEventListener("dragleave", () => this.setGroupDropTarget(target, false));
    target.addEventListener("drop", (event) => {
      if (!this.isRowDrag(event)) return;
      const path = event.dataTransfer?.getData(ROW_MIME) || event.dataTransfer?.getData("text/plain");
      const row = path ? this.rowByPath.get(path) : undefined;
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      this.setGroupDropTarget(target, false);
      const fromGroupKey = event.dataTransfer?.getData(ROW_FROM_GROUP_MIME) || "";
      void this.actions.moveRowsToGroup?.(row, groupField, fromGroupKey, groupKey);
    });
  }

  private setGroupDropTarget(target: HTMLElement, active: boolean): void {
    target.toggleClass("is-drop-target", active);
    const tableWrap = target.closest<HTMLElement>(".db-table-wrap");
    if (tableWrap && target !== tableWrap) tableWrap.toggleClass("is-drop-target", active);
  }

  private isRowDrag(event: DragEvent): boolean {
    return Boolean(this.draggingPath) || Array.from(event.dataTransfer?.types || []).includes(ROW_MIME);
  }

  private canManualReorder(config: ViewConfig): boolean {
    if (!this.actions.moveRowToPosition) return false;
    return !isExplicitlySorted(config);
  }

  private getDropPosition(
    rows: RowData[],
    dragPath: string,
    targetPath: string,
    isAfter: boolean
  ): { beforePath?: string; afterPath?: string } {
    const paths = rows.map((candidate) => candidate.file.path).filter((path) => path !== dragPath);
    const targetIndex = paths.indexOf(targetPath);
    if (targetIndex < 0) return {};
    if (isAfter) {
      return {
        beforePath: targetPath,
        afterPath: targetIndex < paths.length - 1 ? paths[targetIndex + 1] : undefined,
      };
    }
    return {
      beforePath: targetIndex > 0 ? paths[targetIndex - 1] : undefined,
      afterPath: targetPath,
    };
  }

  private async moveRowToDropPosition(
    row: RowData,
    dragPath: string,
    groupField: string | undefined,
    groupKey: string | undefined,
    event: DragEvent,
    beforePath?: string,
    afterPath?: string
  ): Promise<void> {
    const fromGroupKey = event.dataTransfer?.getData(ROW_FROM_GROUP_MIME) || "";
    if (groupField && groupKey != null && fromGroupKey !== groupKey) {
      if (this.actions.moveRowToGroupAndPosition) {
        await this.actions.moveRowToGroupAndPosition(row, groupField, fromGroupKey, groupKey, beforePath, afterPath);
        return;
      }
      await this.actions.moveRowsToGroup?.(row, groupField, fromGroupKey, groupKey);
    }
    this.actions.moveRowToPosition?.(dragPath, beforePath, afterPath);
  }

  private setRowDraggingMode(rowEl: HTMLElement, active: boolean): void {
    const container = rowEl.closest<HTMLElement>(".note-database-container");
    container?.toggleClass("is-row-dragging", active);
    if (!active) {
      container?.querySelectorAll(".db-table th.db-drop-target, .db-table th.db-dragging").forEach((el) => {
        el.classList.remove("db-drop-target", "db-dragging");
      });
    }
  }

  private isPhoneLayout(): boolean {
    return window.activeDocument.body.classList.contains("is-phone");
  }

  private getGroupDefaults(config: ViewConfig, groupField: string, groupKey: string): Record<string, unknown> {
    return resolveGroupCreateDefaults(config, groupField, groupKey);
  }

}
