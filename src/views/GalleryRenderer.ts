import type { ViewPagination } from "./ViewPagination";
import { renderRecordButton, type RunRecordButton } from "./RecordButtonRenderer";
import { App, Menu, setIcon, setTooltip } from "obsidian";
import { isObsidianTagsKey, resolveOptionDisplay, toBooleanValue, toMultiSelectValuesForKey } from "../data/ColumnTypes";
import { isExplicitlySorted } from "../data/ManualOrder";
import { getColumnDisplayType, getNumberDisplayStyle } from "../data/ColumnDisplay";
import { formatDateTimeValueDisplay, formatDateValueDisplay } from "../data/DateTimeFormat";
import { getFileFieldFixedType, isFileFieldKey, isReadonlyFileField } from "../data/FileFields";
import { getRowFileFieldValue } from "../data/FileFieldObsidian";
import { resolveCoverImage } from "../data/CoverImage";
import { formatGroupKeyDisplay, isComputedGroupField } from "../data/GroupDisplay";
import { renderGroupLabel } from "./GroupLabelRenderer";
import { markNoteHoverLink } from "./HoverLinkPreview";
import { parseTextLink } from "../data/TextLink";
import { parseInlineMarkdown } from "../data/InlineMarkdown";
import { ColumnDef, CreateEntryPosition, NO_TITLE_FIELD, RowCreateContext, RowData, ViewConfig } from "../data/types";
import { t } from "../i18n";
import { isHTMLElement } from "./DomGuards";
import { setFieldTooltip } from "./FieldTooltip";
import { getFileTitleDisplay, renderStackedFileTitle } from "./FileTitleDisplay";
import { renderMobileMoveIcon } from "./MobileMoveIcon";
import { renderSpecialFileFieldValue, shouldRenderSpecialFileField } from "./FileFieldRenderer";
import { renderRating, renderProgress, renderProgressRing } from "./NumberDisplayRenderer";
import { renderRelationValue } from "./RelationValueRenderer";
import { renderInlineMarkdown, resolveInlineImageSrc, valueToTooltip } from "./InlineMarkdownRenderer";
import { clampCardFieldWidth, getFieldWidth } from "./ColumnWidth";
import { bindGroupToggle, renderGroupCount, renderGroupExpandControls } from "./GroupExpandControls";
import { type GroupCollapse, getGroupVisibleCount } from "../data/GroupVisibility";
import { DragDropFeedbackState, resolveDropPlacement } from "./DragDropFeedback";
import { resolveTitleFieldDisplay } from "../data/TitleFieldDisplay";
import { promptMoveToPosition } from "./modals/MoveToPositionModal";
import { getMovePositionNeighbors, getMoveTargetNeighbors } from "../data/MovePosition";
import { startMobileRecordTargetMode } from "./MobileRecordTargetMode";
import { setRecordReorderContext } from "./RecordReorderContext";
import { getRecordReorderLabel } from "./RecordReorderLabel";

const ROW_MIME = "application/x-note-database-row";
const ROW_FROM_GROUP_MIME = "application/x-note-database-row-from-group";

export interface GalleryGroup {
  key: string;
  rows: RowData[];
  count: number;
}

export interface GalleryRendererActions {
  page?: ViewPagination;
  /** U1-REL-1：relation 列状态判定所需目标库条目集合（缺省仅做 missing 检测）。 */
  getRelationScopePaths?(col: ColumnDef): ReadonlySet<string> | undefined;
  openRow(row: RowData): void;
  createEntry(defaults?: Record<string, unknown>, position?: CreateEntryPosition): void;
  isRowSelected(row: RowData): boolean;
  toggleRowSelected(row: RowData, selected: boolean, event?: MouseEvent): void;
  areAllRowsSelected(rows: RowData[]): boolean;
  toggleRowsSelected(rows: RowData[], selected: boolean): void;
  editCell(target: HTMLElement, row: RowData, col: ColumnDef, event?: MouseEvent): void;
  editFileName?(target: HTMLElement, row: RowData, currentName: string): void;
  getColumns(config: ViewConfig): ColumnDef[];
  updateCardSize(width: number): void;
  moveRowToPosition(movedPath: string, beforePath?: string, afterPath?: string): void;
  moveRowsToGroup?(row: RowData, field: string, fromGroupKey: string, toGroupKey: string): void | Promise<void>;
  moveRowToGroupAndPosition?(
    row: RowData,
    field: string,
    fromGroupKey: string,
    toGroupKey: string,
    beforePath?: string,
    afterPath?: string
  ): void | Promise<void>;
  groupCollapse: GroupCollapse;
  expandGroup?(field: string, key: string, count: number): void;
  showRowMenu?(event: MouseEvent, row: RowData, context?: RowCreateContext): void;
  showColumnMenu?(event: MouseEvent, col: ColumnDef, anchorEl?: HTMLElement): void;
  editFormula?(col: ColumnDef): void;
  renderRecordIcon?(parent: HTMLElement, row: RowData, config: ViewConfig, compact?: boolean): HTMLElement | null;
  renderGroupSummaries?(parent: HTMLElement, rows: RowData[], config: ViewConfig): void;
  applyConditionalFormat?(element: HTMLElement, row: RowData, config: ViewConfig, targetField?: string): void;
  readonly isReadOnly?: boolean;
  runRecordButton?: RunRecordButton;
  readonly hideCreateEntry?: boolean;
}

interface ParsedLink {
  label: string;
  target: string;
  external: boolean;
}

export class GalleryRenderer {
  private resizeState?: { startX: number; startWidth: number };
  private container: HTMLElement | null = null;
  private rowByPath = new Map<string, RowData>();
  private draggingPath: string | undefined;
  private rowDropFeedback = new DragDropFeedbackState();
  private stopMobileTargetMode?: () => void;

  constructor(private app: App, private actions: GalleryRendererActions) {}

  render(container: HTMLElement, config: ViewConfig, rows: RowData[]): void {
    this.clear(container);
    this.container = container;
    container.style.setProperty("--db-gallery-card-width", `${this.getCardSize(config)}px`);
    this.rowByPath = new Map(rows.map((row) => [row.file.path, row]));
    const displayed = this.actions.page?.take(rows) ?? rows;
    this.renderTotalHeader(container, displayed, rows.length);
    const gallery = this.createGallery(container, config);
    for (const row of displayed) this.renderCard(gallery, config, row, undefined, undefined, undefined, rows);
    this.renderNewCard(gallery, undefined, rows);
  }

  renderGrouped(container: HTMLElement, config: ViewConfig, groups: GalleryGroup[], groupField: string): void {
    this.clear(container);
    this.container = container;
    container.style.setProperty("--db-gallery-card-width", `${this.getCardSize(config)}px`);
    this.rowByPath = new Map(groups.flatMap((group) => group.rows.map((row) => [row.file.path, row] as const)));
    this.actions.groupCollapse.capture(groupField, groups);
    const grouped = container.createDiv({ cls: "db-gallery-grouped" });
    for (const group of groups) {
      const section = grouped.createDiv({ cls: "db-gallery-group" });
      const header = section.createDiv({ cls: "db-gallery-group-header" });
      this.setupGroupDropTarget(header, groupField, group.key);
      const collapsed = this.actions.groupCollapse.isCollapsed(groupField, group.key);
      section.toggleClass("is-collapsed", collapsed);
      const toggle = header.createEl("button", {
        cls: `db-gallery-group-toggle${collapsed ? " is-collapsed" : ""}`,
        attr: { type: "button", "aria-label": collapsed ? t("group.expand") : t("group.collapse") },
      });
      toggle.createSpan({ cls: "db-collapse-triangle" });
      bindGroupToggle(toggle, this.actions.groupCollapse, groupField, group.key, collapsed);
      const count = getGroupVisibleCount(config, groupField, group.key, group.rows.length);
      const candidates = collapsed ? [] : group.rows.slice(0, count);
      const displayed = this.actions.page?.take(candidates, groupField
        ? { field: groupField, key: group.key, rows: group.rows } : undefined) ?? candidates;
      this.renderGroupCheckbox(header, displayed);
      renderGroupLabel(header, config, groupField, group.key, "db-gallery-group-title");
      renderGroupCount(header, "db-gallery-group-count", config, displayed.length, group.count);
      if (displayed.length) this.actions.renderGroupSummaries?.(header, displayed, config);
      if (collapsed) continue;
      const gallery = this.createGallery(section, config);
      this.setupGroupDropTarget(gallery, groupField, group.key);
      for (const row of displayed) this.renderCard(gallery, config, row, groupField, group.key, groups, group.rows);
      const footer = gallery.createDiv({ cls: "db-gallery-group-footer" });
      const computedGroup = isComputedGroupField(config, groupField);
      this.renderNewCard(footer, computedGroup ? undefined : { [groupField]: group.key || "" }, group.rows, computedGroup);
      renderGroupExpandControls(footer, config, groupField, group.key, group.rows.length, this.actions);
    }
  }

  private renderTotalHeader(container: HTMLElement, rows: RowData[], total: number): void {
    const header = container.createDiv({ cls: "db-gallery-total-header" });
    this.renderGroupCheckbox(header, rows);
    header.createSpan({ cls: "db-gallery-group-title", text: t("common.total") });
    header.createSpan({ cls: "db-gallery-group-count", text: String(total) });
  }

  private renderGroupCheckbox(parent: HTMLElement, rows: RowData[]): void {
    if (this.actions.isReadOnly) return;
    const checkbox = parent.createEl("input", { cls: "db-gallery-group-checkbox", attr: { type: "checkbox" } });
    checkbox.disabled = !rows.length;
    checkbox.checked = this.actions.areAllRowsSelected(rows);
    checkbox.indeterminate = rows.some((row) => this.actions.isRowSelected(row)) && !checkbox.checked;
    checkbox.onclick = (event) => event.stopPropagation();
    checkbox.onchange = () => this.actions.toggleRowsSelected(rows, checkbox.checked);
  }

  private createGallery(container: HTMLElement, config: ViewConfig): HTMLElement {
    const gallery = container.createDiv({ cls: "db-gallery" });
    // --db-gallery-card-width 由 container 级设置，所有分组 gallery inherit，
    // 拖动调整时联动更新（对齐 Board 的容器级 --db-board-column-width）。
    gallery.style.setProperty("--db-gallery-cover-ratio", String(this.getCoverRatio(config)));
    return gallery;
  }

  private renderCard(gallery: HTMLElement, config: ViewConfig, row: RowData, groupField?: string, groupKey?: string, groups?: GalleryGroup[], allRows?: RowData[]): void {
    const card = gallery.createDiv({
      cls: "db-gallery-card",
      attr: { "data-note-database-row-path": row.file.path, title: row.file.path },
    });
    this.actions.applyConditionalFormat?.(card, row, config);
    this.attachRowContextMenu(card, row, {
      visibleRows: allRows,
      groups: groupField && groupKey != null ? [{ field: groupField, key: groupKey }] : undefined,
    });
    if (allRows) {
      if (this.canManualReorder(config)) this.setupReorderDrag(card, config, row, allRows, groupField, groupKey);
      else this.setupGroupedCardDrag(card, row, groupField, groupKey);
    }
    if (!this.isPhoneLayout()) {
      const resizeHandle = card.createDiv({ cls: "db-gallery-card-resize-handle" });
      resizeHandle.addEventListener("mousedown", (event) => this.startCardResize(event, config));
      resizeHandle.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    }
    if (config.galleryImageField) this.renderCover(card, config, row);

    const body = card.createDiv({ cls: "db-gallery-card-body" });
    const controls = body.createDiv({ cls: "db-gallery-card-controls" });
    if (!this.actions.isReadOnly) {
      const checkbox = controls.createEl("input", { cls: "db-gallery-card-checkbox", attr: { type: "checkbox" } });
      checkbox.checked = this.actions.isRowSelected(row);
      checkbox.onclick = (event) => {
        event.stopPropagation();
        this.actions.toggleRowSelected(row, !this.actions.isRowSelected(row), event);
      };
    }
    const openBtn = controls.createEl("button", {
      cls: "db-gallery-card-open",
    });
    setIcon(openBtn, "maximize-2");
    setTooltip(openBtn, t("menu.openNote"), { delay: 100 });
    openBtn.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.actions.openRow(row);
    };
    if (!this.actions.isReadOnly && this.isPhoneLayout() && (this.canManualReorder(config) || Boolean(groupField && groups?.length))) {
      this.renderMobileMoveButton(controls, config, row, allRows || [], groupField, groupKey, groups);
    }

    const columns = this.actions.getColumns(config);
    const titleField = this.getTitleField(config);
    const title = titleField ? resolveTitleFieldDisplay(row, config, titleField) : undefined;
    if (title && !title.isHidden) {
      const titleLine = body.createDiv({ cls: "db-record-title-line" });
      this.actions.renderRecordIcon?.(titleLine, row, config);
      const titleEl = titleLine.createDiv({
        cls: "db-gallery-card-title",
        attr: { title: title.isFileTitle ? row.file.path : title.isEmpty ? "" : title.text },
      });
      markNoteHoverLink(titleEl, row.file.path, row.file.path);
      if (title.isFileTitle) {
        renderStackedFileTitle(titleEl, getFileTitleDisplay(row), true);
        if (!this.actions.isReadOnly && this.actions.editFileName) {
          titleEl.addClass("db-editable-cell");
          setFieldTooltip(titleEl, row.file.path, t("cell.doubleClickRename"));
          titleEl.addEventListener("dblclick", (event) => {
            event.stopPropagation();
            this.actions.editFileName?.(titleEl, row, row.file.basename);
          });
        }
      } else {
        titleEl.textContent = title.text;
        if (title.isEmpty) titleEl.addClass("is-empty-title");
      }
    }
    const meta = body.createDiv({ cls: "db-gallery-meta" });
    const fields = columns.filter((col) => col.key !== titleField);
    for (const col of fields) {
      const value = this.getCellValue(row, col);
      const displayType = this.getDisplayType(config, col);
      const empty = this.isEmptyValue(value) && displayType !== "checkbox" && col.type !== "button";
      if (empty && !this.shouldShowEmptyField(config, col)) continue;
      const displayValue = empty ? this.getEmptyDisplayValue(col, displayType) : value;
      const item = meta.createDiv({ cls: "db-gallery-field", attr: { "data-note-database-column-key": col.key } });
      this.actions.applyConditionalFormat?.(item, row, config, col.key);
      item.style.setProperty("--db-card-field-width", `${this.getCardFieldWidth(config, col)}px`);
      setFieldTooltip(item, displayValue, col.label);
      if (empty) item.addClass("is-empty-field");
      if (displayType === "checkbox") item.addClass("is-checkbox-field");
      if (col.wrap) item.addClass("db-gallery-field-wrap");
      const label = item.createSpan({ cls: "db-gallery-field-label", text: col.label });
      this.attachColumnContextMenu(item, col);
      this.attachColumnContextMenu(label, col);
      this.renderValue(item, row, col, displayValue, empty, displayType);
    }
  }

  private attachRowContextMenu(el: HTMLElement, row: RowData, context?: RowCreateContext): void {
    if (context) setRecordReorderContext(el, context);
    el.addEventListener("contextmenu", (event) => {
      if (isHTMLElement(event.target) && event.target.closest("input, select, textarea, button")) return;
      this.actions.showRowMenu?.(event, row, context);
    });
  }

  private attachColumnContextMenu(el: HTMLElement, col: ColumnDef): void {
    el.addEventListener("contextmenu", (event) => {
      if (!this.actions.showColumnMenu) return;
      if (isHTMLElement(event.target) && event.target.closest("input, select, textarea, button, a")) return;
      event.preventDefault();
      event.stopPropagation();
      this.actions.showColumnMenu(event, col, el);
    });
  }

  /** Phone layouts use a compact menu instead of HTML drag and drop. */
  private renderMobileMoveButton(
    card: HTMLElement,
    config: ViewConfig,
    row: RowData,
    rows: RowData[],
    groupField?: string,
    groupKey?: string,
    groups?: GalleryGroup[]
  ): void {
    const button = card.createEl("button", {
      cls: "db-card-mobile-move-btn",
      attr: { type: "button", title: t("mobile.moveCard"), "aria-label": t("mobile.moveCard") },
    });
    renderMobileMoveIcon(button);
    button.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const menu = new Menu();
      if (this.canManualReorder(config)) this.addMobilePositionItems(menu, row, rows, button, config, groupField, groupKey, groups);
      if (groupField && groupKey != null && groups?.length) {
        if (this.canManualReorder(config)) menu.addSeparator();
        for (const group of groups) {
          if (group.key === groupKey) continue;
          const groupLabel = formatGroupKeyDisplay(config, groupField, group.key);
          menu.addItem((item) => item
            .setTitle(`${t("mobile.moveTo")} ${groupLabel}`)
            .setIcon("folder-input")
            .onClick(() => {
              const paths = group.rows.map((candidate) => candidate.file.path).filter((path) => path !== row.file.path);
              if (this.actions.moveRowToGroupAndPosition) {
                void this.actions.moveRowToGroupAndPosition(row, groupField, groupKey, group.key, paths[paths.length - 1], undefined);
              } else {
                void this.actions.moveRowsToGroup?.(row, groupField, groupKey, group.key);
              }
            }));
        }
      }
      menu.showAtMouseEvent(event);
    };
  }

  /** Add local rank movement actions shared by grouped and ungrouped cards. */
  private addMobilePositionItems(
    menu: Menu, row: RowData, rows: RowData[], button: HTMLElement, config: ViewConfig,
    groupField?: string, groupKey?: string, groups?: GalleryGroup[]
  ): void {
    const paths = rows.map((candidate) => candidate.file.path);
    const index = paths.indexOf(row.file.path);
    const move = (targetIndex: number) => {
      const remaining = paths.filter((path) => path !== row.file.path);
      const boundedIndex = Math.max(0, Math.min(targetIndex, remaining.length));
      this.actions.moveRowToPosition(row.file.path, remaining[boundedIndex - 1], remaining[boundedIndex]);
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
          if (neighbors) this.actions.moveRowToPosition(row.file.path, neighbors.previousPath, neighbors.nextPath);
        });
      }));
    const root = button.closest<HTMLElement>(".db-gallery-grouped") || button.closest<HTMLElement>(".db-gallery");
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
              this.actions.moveRowToPosition(row.file.path, neighbors.previousPath, neighbors.nextPath);
            }
          },
        });
      }));
  }

  private setupGroupedCardDrag(card: HTMLElement, row: RowData, groupField?: string, groupKey?: string): void {
    if (!groupField || groupKey == null || this.actions.isReadOnly || !this.actions.moveRowsToGroup) return;
    if (this.isPhoneLayout()) return;
    card.draggable = true;
    card.addEventListener("dragstart", (event) => {
      if (isHTMLElement(event.target) && event.target.closest("input, select, textarea, button, .db-gallery-card-resize-handle")) {
        event.preventDefault();
        return;
      }
      event.dataTransfer?.setData(ROW_MIME, row.file.path);
      event.dataTransfer?.setData("text/plain", row.file.path);
      event.dataTransfer?.setData(ROW_FROM_GROUP_MIME, groupKey);
      card.addClass("is-dragging");
    });
    card.addEventListener("dragend", () => card.removeClass("is-dragging"));
  }

  private setupReorderDrag(card: HTMLElement, config: ViewConfig, row: RowData, rows: RowData[], groupField?: string, groupKey?: string): void {
    if (this.actions.isReadOnly || this.isPhoneLayout() || !this.canManualReorder(config)) return;
    card.draggable = true;
    card.addEventListener("dragstart", (event) => {
      if (isHTMLElement(event.target) && event.target.closest("input, select, textarea, button, .db-gallery-card-resize-handle")) {
        event.preventDefault();
        return;
      }
      event.dataTransfer?.setData(ROW_MIME, row.file.path);
      event.dataTransfer?.setData("text/plain", row.file.path);
      if (groupKey != null) event.dataTransfer?.setData(ROW_FROM_GROUP_MIME, groupKey);
      this.draggingPath = row.file.path;
      card.addClass("is-dragging");
    });
    card.addEventListener("dragend", () => {
      this.draggingPath = undefined;
      card.removeClass("is-dragging");
      this.rowDropFeedback.clear();
    });
    card.addEventListener("dragover", (event) => {
      const dragPath = this.draggingPath;
      if (!dragPath || dragPath === row.file.path) return;
      if (!this.isRowDrag(event)) return;
      event.preventDefault();
      this.rowDropFeedback.update(card, resolveDropPlacement(card, event, "horizontal"));
    });
    card.addEventListener("dragleave", () => {
      this.rowDropFeedback.clearTarget(card);
    });
    card.addEventListener("drop", (event) => {
      if (!this.isRowDrag(event)) return;
      const dragPath = this.draggingPath || event.dataTransfer?.getData(ROW_MIME);
      if (!dragPath || dragPath === row.file.path) return;
      if (!this.rowByPath.has(dragPath)) return;
      event.preventDefault();
      event.stopPropagation();
      this.draggingPath = undefined;
      const placement = this.rowDropFeedback.getPlacement(card) || resolveDropPlacement(card, event, "horizontal");
      this.rowDropFeedback.clear();
      const isAfter = placement === "after";
      const currentPaths = rows.map((r) => r.file.path).filter((path) => path !== dragPath);
      const targetIndex = currentPaths.indexOf(row.file.path);
      const beforePath = isAfter ? row.file.path : (targetIndex > 0 ? currentPaths[targetIndex - 1] : undefined);
      const afterPath = isAfter ? (targetIndex < currentPaths.length - 1 ? currentPaths[targetIndex + 1] : undefined) : row.file.path;
      const fromGroupKey = event.dataTransfer?.getData(ROW_FROM_GROUP_MIME) || "";
      const draggedRow = this.rowByPath.get(dragPath);
      if (groupField && groupKey != null && fromGroupKey !== groupKey && draggedRow) {
        if (this.actions.moveRowToGroupAndPosition) {
          void this.actions.moveRowToGroupAndPosition(draggedRow, groupField, fromGroupKey, groupKey, beforePath, afterPath);
        } else {
          void Promise.resolve(this.actions.moveRowsToGroup?.(draggedRow, groupField, fromGroupKey, groupKey))
            .then(() => this.actions.moveRowToPosition(dragPath, beforePath, afterPath));
        }
      } else {
        this.actions.moveRowToPosition(dragPath, beforePath, afterPath);
      }
    });
  }

  private setupGroupDropTarget(target: HTMLElement, groupField: string, groupKey: string): void {
    if (this.actions.isReadOnly || !this.actions.moveRowsToGroup) return;
    target.addEventListener("dragover", (event) => {
      if (!this.isRowDrag(event)) return;
      event.preventDefault();
      target.addClass("is-drop-target");
    });
    target.addEventListener("dragleave", () => target.removeClass("is-drop-target"));
    target.addEventListener("drop", (event) => {
      if (!this.isRowDrag(event)) return;
      const path = event.dataTransfer?.getData(ROW_MIME) || event.dataTransfer?.getData("text/plain");
      const row = path ? this.rowByPath.get(path) : undefined;
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      target.removeClass("is-drop-target");
      const fromGroupKey = event.dataTransfer?.getData(ROW_FROM_GROUP_MIME) || "";
      void this.actions.moveRowsToGroup?.(row, groupField, fromGroupKey, groupKey);
    });
  }

  private isRowDrag(event: DragEvent): boolean {
    return Boolean(this.draggingPath) || Array.from(event.dataTransfer?.types || []).includes(ROW_MIME);
  }

  private canManualReorder(config: ViewConfig): boolean {
    return !isExplicitlySorted(config);
  }

  private isPhoneLayout(): boolean {
    return window.activeDocument.body.classList.contains("is-phone");
  }

  private renderCover(card: HTMLElement, config: ViewConfig, row: RowData): void {
    const cover = card.createDiv({ cls: "db-gallery-cover" });
    cover.style.setProperty("--db-gallery-image-fit", config.galleryImageFit || "cover");
    const image = resolveCoverImage(config.galleryImageField, row, this.app);
    if (!image) {
      cover.addClass("is-empty");
      setIcon(cover.createSpan({ cls: "db-gallery-cover-placeholder" }), "image");
      return;
    }
    const coverLink = cover.createDiv({
      cls: "db-gallery-cover-button",
      attr: { role: "button", tabindex: "0", "aria-label": image.label },
    });
    setTooltip(coverLink, image.label, { delay: 100 });
    const openCover = (): void => {
      void this.openTarget(row, image.target, image.external);
    };
    coverLink.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      openCover();
    };
    coverLink.onkeydown = (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        openCover();
      }
    };
    coverLink.createEl("img", { attr: { src: image.src, alt: image.alt, draggable: "false" } });
  }

  private renderNewCard(gallery: HTMLElement, defaults?: Record<string, unknown>, rows: RowData[] = [], computedGroup = false): void {
    if (this.actions.isReadOnly || this.actions.hideCreateEntry) return;
    if (computedGroup) {
      gallery.createEl("button", { cls: "db-gallery-new-card is-disabled", text: t("group.computedCreateDisabled"), attr: { disabled: "true" } });
      return;
    }
    const button = gallery.createEl("button", { cls: "db-gallery-new-card", text: `+ ${t("toolbar.new")}` });
    button.onclick = () => this.createEntryNearEnd(defaults, rows);
  }

  private createEntryNearEnd(defaults: Record<string, unknown> | undefined, rows: RowData[]): void {
    this.actions.createEntry(defaults, this.getCreatePosition(rows));
  }

  private getCreatePosition(rows: RowData[]): CreateEntryPosition | undefined {
    const last = rows[rows.length - 1];
    return last ? { afterPath: last.file.path } : undefined;
  }

  private getCellValue(row: RowData, col: ColumnDef): unknown {
    if (col.key === "file.name") return getFileTitleDisplay(row).displayPath;
    if (isFileFieldKey(col.key)) return getRowFileFieldValue(row, col.key);
    if (col.type === "computed" || col.type === "rollup") {
      return row.computed[col.type === "computed" ? col.computedKey || col.key : col.key];
    }
    if (isObsidianTagsKey(col.key)) return toMultiSelectValuesForKey(col.key, row.frontmatter[col.key]);
    return row.frontmatter[col.key];
  }

  private getTitleField(config: ViewConfig): string | undefined {
    if (config.titleField === NO_TITLE_FIELD) return undefined;
    return config.titleField || "file.name";
  }

  private renderValue(item: HTMLElement, row: RowData, col: ColumnDef, value: unknown, empty = false, displayType: ColumnDef["type"] = col.type): void {
    if (col.type === "button") { renderRecordButton(item, row, col, this.actions.runRecordButton, this.actions.isReadOnly); return; }
    const valueEl = item.createDiv({ cls: "db-gallery-field-value" });
    if (empty) valueEl.addClass("db-card-empty-placeholder");
    item.addEventListener("click", (event) => {
      if (this.actions.isReadOnly || isReadonlyFileField(col.key)) return;
      if (isHTMLElement(event.target) && event.target.closest("a, button, input, textarea, .db-cell-editing")) return;
      event.stopPropagation();
      this.actions.editCell(valueEl, row, col, event);
    });
    if (displayType === "checkbox") {
      valueEl.addClass("db-checkbox-cell");
      const cb = valueEl.createEl("input", { attr: { type: "checkbox" } });
      cb.checked = toBooleanValue(value);
      if (col.type === "computed") {
        // 计算型 checkbox：点击打开公式编辑器
        cb.disabled = !!this.actions.isReadOnly;
        cb.onclick = (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!this.actions.isReadOnly) this.actions.editFormula?.(col);
        };
      } else {
        cb.onclick = (event) => event.stopPropagation();
        cb.disabled = !!this.actions.isReadOnly;
        if (!this.actions.isReadOnly) {
          cb.onchange = () => {
            void this.actions.editCell(valueEl, row, col);
          };
        }
      }
      setFieldTooltip(valueEl, cb.checked ? t("common.true") : t("common.false"));
      return;
    }
    if (shouldRenderSpecialFileField(col) && renderSpecialFileFieldValue(valueEl, this.app, row, col, value, {
      tagsContainerClass: "db-gallery-badges",
      linkItemClass: "db-gallery-link",
    })) {
      valueEl.addClass("has-badges");
      return;
    }
    if (col.type === "select" || col.type === "status") {
      this.renderBadge(valueEl, col, String(value));
      return;
    }
    if (col.type === "multi-select") {
      valueEl.addClass("has-badges");
      const wrap = valueEl.createDiv({ cls: "db-gallery-badges" });
      const values = toMultiSelectValuesForKey(col.key, value);
      setFieldTooltip(wrap, values);
      for (const entry of values) this.renderBadge(wrap, col, entry);
      return;
    }
    if (col.type === "relation" && renderRelationValue(valueEl, this.app, row, value, true, { scopePaths: this.actions.getRelationScopePaths?.(col) })) {
      valueEl.addClass("has-badges");
      return;
    }
    if (displayType === "date" || displayType === "datetime") {
      valueEl.addClass("db-date-value");
      valueEl.textContent = displayType === "datetime"
        ? formatDateTimeValueDisplay(value, { mode: "full", showTimeWhenMissing: true })
        : formatDateValueDisplay(value);
      setFieldTooltip(valueEl, valueEl.textContent);
      return;
    }

    if (col.textRenderMode === "markdown" && !isFileFieldKey(col.key)) {
      const mdValues = Array.isArray(value) ? value : [value];
      const parsed = mdValues.map((entry) => parseInlineMarkdown(entry));
      if (parsed.some((nodes) => nodes !== null)) {
        valueEl.empty();
        const onOpenLink = (target: string, external: boolean): void => {
          void this.openTarget(row, target, external);
        };
        const onResolveImage = (target: string, external: boolean): string | null =>
          resolveInlineImageSrc(this.app, row, target, external);
        parsed.forEach((nodes, idx) => {
          if (idx > 0) valueEl.appendText(", ");
          if (nodes) {
            if (parsed.length === 1) renderInlineMarkdown(valueEl, nodes, { app: this.app, onOpenLink, onResolveImage, sourcePath: row.file.path });
            else renderInlineMarkdown(valueEl.createSpan(), nodes, { app: this.app, onOpenLink, onResolveImage, sourcePath: row.file.path });
          } else {
            valueEl.appendText(String(mdValues[idx]));
          }
        });
        setFieldTooltip(valueEl, valueToTooltip(value));
        return;
      }
    }

    if (col.textRenderMode === "link") {
      const values = Array.isArray(value) ? value : [value];
      const links = values
        .map((entry) => parseTextLink(entry))
        .filter((entry): entry is ParsedLink => entry !== null);
      if (links.length > 0) {
        for (const link of links) this.renderLink(valueEl, row, link);
        return;
      }
    }

    if (displayType === "number") {
      const num = typeof value === "number" ? value : parseFloat(String(value));
      if (!isNaN(num)) {
        const style = getNumberDisplayStyle(col);
        if (style === "rating") { renderRating(valueEl, num, col.numberDisplayConfig); return; }
        if (style === "progress") { renderProgress(valueEl, num, col.numberDisplayConfig); return; }
        if (style === "ring") { renderProgressRing(valueEl, num, col.numberDisplayConfig); return; }
      }
    }
    valueEl.textContent = Array.isArray(value) ? value.join(", ") : String(value);
    setFieldTooltip(valueEl, valueEl.textContent);
  }

  renderCardFieldContent(row: RowData, col: ColumnDef, config: ViewConfig): HTMLElement {
    const value = this.getCellValue(row, col);
    const displayType = this.getDisplayType(config, col);
    const empty = this.isEmptyValue(value) && displayType !== "checkbox" && col.type !== "button";
    const displayValue = empty ? this.getEmptyDisplayValue(col, displayType) : value;
    const item = window.activeDocument.createElement("div");
    item.className = "db-gallery-field";
    item.setAttribute("data-note-database-column-key", col.key);
    this.actions.applyConditionalFormat?.(item, row, config, col.key);
    item.style.setProperty("--db-card-field-width", `${this.getCardFieldWidth(config, col)}px`);
    setFieldTooltip(item, displayValue, col.label);
    if (empty) item.classList.add("is-empty-field");
    if (displayType === "checkbox") item.classList.add("is-checkbox-field");
    if (col.wrap) item.classList.add("db-gallery-field-wrap");
    const label = item.createSpan({ cls: "db-gallery-field-label", text: col.label });
    this.attachColumnContextMenu(item, col);
    this.attachColumnContextMenu(label, col);
    this.renderValue(item, row, col, displayValue, empty, displayType);
    return item;
  }

  private isEmptyValue(value: unknown): boolean {
    return value == null || value === "" || (Array.isArray(value) && value.length === 0);
  }

  private shouldShowEmptyField(config: ViewConfig, col: ColumnDef): boolean {
    return config.showEmptyFields === true;
  }

  private getEmptyDisplayValue(col: ColumnDef, displayType: ColumnDef["type"] = col.type): unknown {
    if (displayType === "multi-select") return [t("common.empty")];
    if (displayType === "checkbox") return false;
    return t("common.empty");
  }

  private renderBadge(parent: HTMLElement, col: ColumnDef, value: string): void {
    const resolved = resolveOptionDisplay(col, value);
    const display = resolved.value || t("common.empty");
    const badge = parent.createSpan({ cls: "status-badge", text: display });
    badge.title = display;
    badge.addClass(`status-color-${resolved.option?.color || "gray"}`);
  }

  private renderLink(parent: HTMLElement, row: RowData, link: ParsedLink): void {
    const anchor = parent.createEl("a", { cls: "db-gallery-link", text: link.label, attr: { title: link.label } });
    anchor.href = link.external ? link.target : "#";
    if (!link.external) markNoteHoverLink(anchor, link.target, row.file.path);
    anchor.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.openTarget(row, link.target, link.external);
    };
  }

  private async openTarget(row: RowData, target: string, external: boolean): Promise<void> {
    if (external) {
      window.open(target);
      return;
    }
    await this.app.workspace.openLinkText(target, row.file.path);
  }

  private getCardSize(config: ViewConfig): number {
    return Math.max(160, Math.min(420, Math.round(config.galleryCardSize || 250)));
  }

  private startCardResize(event: MouseEvent, config: ViewConfig): void {
    event.preventDefault();
    event.stopPropagation();
    this.resizeState = {
      startX: event.clientX,
      startWidth: this.getCardSize(config),
    };
    window.activeDocument.addEventListener("mousemove", this.handleCardResize);
    window.activeDocument.addEventListener("mouseup", this.finishCardResize);
  }

  private readonly handleCardResize = (event: MouseEvent): void => {
    if (!this.resizeState) return;
    event.preventDefault();
    event.stopPropagation();
    const width = this.clampCardSize(this.resizeState.startWidth + event.clientX - this.resizeState.startX);
    // 设 container 级变量，所有分组 gallery 联动更新（而非仅当前 gallery）。
    this.container?.style.setProperty("--db-gallery-card-width", `${width}px`);
  };

  private readonly finishCardResize = (event: MouseEvent): void => {
    if (!this.resizeState) return;
    event.preventDefault();
    event.stopPropagation();
    const width = this.clampCardSize(this.resizeState.startWidth + event.clientX - this.resizeState.startX);
    window.activeDocument.removeEventListener("mousemove", this.handleCardResize);
    window.activeDocument.removeEventListener("mouseup", this.finishCardResize);
    this.resizeState = undefined;
    this.actions.updateCardSize(width);
  };

  private clampCardSize(width: number): number {
    return Math.max(160, Math.min(420, Math.round(width)));
  }

  private getCoverRatio(config: ViewConfig): number {
    return Math.max(0.35, Math.min(2.5, config.galleryImageAspectRatio || 0.75));
  }

  private getCardFieldWidth(config: ViewConfig, col: ColumnDef): number {
    return clampCardFieldWidth(getFieldWidth(config, col), this.getCardSize(config));
  }

  private getDisplayType(config: ViewConfig, col: ColumnDef): ColumnDef["type"] {
    if (isFileFieldKey(col.key)) return getFileFieldFixedType(col.key);
    return getColumnDisplayType(col, config.schema.computedFields);
  }

  private clear(container: HTMLElement): void {
    this.stopMobileTargetMode?.();
    this.stopMobileTargetMode = undefined;
    this.rowDropFeedback.clear();
    container.querySelectorAll(".db-gallery, .db-gallery-grouped, .db-gallery-total-header").forEach((el) => el.remove());
  }
}
