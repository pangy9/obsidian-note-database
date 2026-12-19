import type { ViewConfig } from "../data/types";
import { t } from "../i18n";
import { createDropdownField } from "./DropdownField";

const presets = [50, 100, 200, 500];

export function renderPageSizeSetting(
  panel: HTMLElement,
  config: ViewConfig,
  actions: { onChange(label?: string): void },
): void {
  const chart = config.viewType === "chart";
  const label = t(chart ? "pagination.details" : "pagination.size");
  const block = panel.createDiv({ cls: "db-page-size-setting" });
  block.dataset.creationDefault = "pageSize";
  block.createDiv({ cls: "db-view-config-section-title", text: t("pagination.section") });
  const row = block.createDiv({ cls: "db-view-config-row" });
  row.createDiv({ cls: "db-view-config-label", text: label });
  const field = row.createDiv({ cls: "db-view-config-field" });
  const input = field.createEl("input", {
    cls: "db-page-size-input",
    attr: { type: "number", min: "1", step: "1", placeholder: t("pagination.all"), "aria-label": label },
  });
  const current = () => config.pageSize ?? (chart ? 100 : 0);
  const size = current();
  input.value = String(size || "");
  input.hidden = !size || presets.includes(size);
  const save = (next: number) => {
    if (next === current()) return;
    config.pageSize = next || undefined;
    actions.onChange(label);
  };
  const options = presets.map(count => ({ value: String(count), text: t("pagination.count", { count }) }));
  if (!chart) options.unshift({ value: "0", text: t("pagination.all") });
  options.push({ value: "custom", text: t("pagination.custom") });
  const { button } = createDropdownField({
    parent: field, label, options, value: input.hidden ? String(size) : "custom",
    className: "db-view-config-dropdown", popoverClassName: "db-view-config-dropdown-popover",
    hideLabel: true, focusOptions: true,
    onChange: value => {
      input.hidden = value !== "custom";
      if (input.hidden) {
        input.value = String(Number(value) || "");
        save(Number(value));
      } else {
        input.focus();
        input.select();
      }
    },
  });
  button.setAttribute("aria-label", label);
  input.onchange = () => {
    const next = Number(input.value);
    if (Number.isSafeInteger(next) && next > 0) save(next);
    else input.value = String(current() || "");
  };
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter") input.blur();
    if (event.key === "Escape") {
      event.stopPropagation();
      input.value = String(current() || "");
      button.focus();
    }
  };
  block.createDiv({ cls: "db-view-config-help", text: t(chart ? "pagination.detailsHelp" : "pagination.help") });
}
