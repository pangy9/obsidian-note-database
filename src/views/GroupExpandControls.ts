import type { ViewPagination } from "./ViewPagination";
import { t } from "../i18n";
import { type GroupCollapse, getGroupRowLimit, getGroupVisibleCount } from "../data/GroupVisibility";
import { ViewConfig } from "../data/types";

/** Group counts reflect pagination and per-group limits, not DOM virtualization. */
export function groupCountText(config: ViewConfig, shown: number, total: number): string {
  return config.pageSize || getGroupRowLimit(config) || shown !== total ? `${shown} / ${total}` : String(total);
}

export function renderGroupCount(parent: HTMLElement, cls: string, config: ViewConfig, shown: number, total: number): void {
  const count = parent.createSpan({ cls, text: groupCountText(config, shown, total) });
  count.title = t("pagination.progress", { shown, total });
}

export interface GroupExpandActions {
  page?: ViewPagination;
  expandGroup?(field: string, key: string, count: number): void;
}

/** Render the "+N / 完全展开 / 收起" controls at a group's bottom when row limiting applies.
 *  count semantics for expandGroup: -1 = fully expanded, positive M = show M, 0 = reset to limit.
 *  Returns true if any control was rendered. */
export function renderGroupExpandControls(
  parent: HTMLElement,
  config: ViewConfig,
  field: string,
  key: string,
  totalCount: number,
  actions: GroupExpandActions
): boolean {
  const limit = getGroupRowLimit(config);
  // Finish loading the current candidates before offering more from this group.
  if (limit <= 0 || totalCount <= limit || actions.page?.hasMore) return false;
  const visible = getGroupVisibleCount(config, field, key, totalCount);
  const hidden = totalCount - visible;
  const expandedBeyondLimit = visible > limit;
  if (hidden <= 0 && !expandedBeyondLimit) return false;

  const resize = (count: number) => {
    actions.page?.adjustGroupLimit(field, key, count < 0 ? Infinity : count || limit);
    actions.expandGroup?.(field, key, count);
  };
  const row = parent.createDiv({ cls: "db-group-expand-controls" });
  if (hidden > 0) {
    const more = row.createEl("button", {
      cls: "db-group-expand-btn db-group-expand-more",
      text: t("group.expandMore", { count: Math.min(limit, hidden) }),
    });
    more.onclick = () => resize(visible + limit);
    const all = row.createEl("button", {
      cls: "db-group-expand-btn db-group-expand-all",
      text: t("group.expandAll"),
    });
    all.onclick = () => resize(-1);
  }
  if (expandedBeyondLimit) {
    const collapse = row.createEl("button", {
      cls: "db-group-expand-btn db-group-collapse",
      text: t("group.collapseToLimit"),
    });
    collapse.onclick = () => resize(0);
  }
  return true;
}

/** The modifier follows the clicked arrow's direction even in a mixed group. */
export function bindGroupToggle(
  button: HTMLButtonElement, collapse: GroupCollapse | undefined,
  field: string, key: string, collapsed: boolean,
): void {
  button.setAttribute("aria-expanded", String(!collapsed));
  button.title = t("group.toggleAllHint");
  button.onclick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    collapse?.toggle(field, key, event.altKey);
  };
}
