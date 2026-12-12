import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupCollapse, getGroupVisibleCount } from "../data/GroupVisibility";
import type { ViewConfig } from "../data/types";
import { bindGroupToggle } from "../views/GroupExpandControls";
import { ToolbarRenderer } from "../views/ToolbarRenderer";
import { setLocale, t } from "../i18n";

vi.mock("obsidian", () => ({
  setIcon() {}, setTooltip() {}, addIcon() {}, Modal: class {}, Component: class {},
  TFile: class {}, SuggestModal: class {}, FuzzySuggestModal: class {}, Notice: class {},
}));

afterEach(() => setLocale("system"));

function fixture() {
  const config = {
    collapsedGroups: { status: ["filtered", "A"], owner: ["Kim"] },
    groupRowLimit: 5, expandedGroupRows: { status: { A: 10 } },
  } as unknown as ViewConfig;
  const changed = vi.fn();
  const groups = new GroupCollapse(() => config, changed);
  groups.capture("status", [
    { key: "A", subgroups: [{ key: "Kim" }, { key: "Lin" }] },
    { key: "B", subgroups: [{ key: "Lin" }] },
    { key: "empty" },
  ], "owner");
  return { config, groups, changed };
}

describe("group headers", () => {
  it("changes rendered keys once, without changing hidden groups, row counts or the previous snapshot", () => {
    const { config, groups, changed } = fixture();
    const before = config.collapsedGroups;
    expect(groups.canSetAll("status", true)).toBe(true);
    expect(groups.canSetAll("status", false)).toBe(true);
    groups.setAll("status", true);
    expect(before?.status).toEqual(["filtered", "A"]);
    expect(config.collapsedGroups?.status).toEqual(["filtered", "A", "B", "empty"]);
    expect(groups.canSetAll("status", true)).toBe(false);
    groups.setAll("status", true);
    expect(changed).toHaveBeenCalledTimes(1);
    groups.setAll("status", false);
    expect(config.collapsedGroups).toEqual({ status: ["filtered"], owner: ["Kim"] });
    expect(getGroupVisibleCount(config, "status", "A", 20)).toBe(10);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("preserves filtered keys updated after the last render", () => {
    const { config, groups } = fixture();
    config.collapsedGroups = { status: ["external", "A"] };
    groups.setAll("status", true);
    expect(config.collapsedGroups.status).toEqual(["external", "A", "B", "empty"]);
  });

  it("deduplicates board subgroups and keeps them independent of closed parent columns", () => {
    const { config, groups } = fixture();
    groups.setAll("owner", true);
    expect(config.collapsedGroups).toEqual({ status: ["filtered", "A"], owner: ["Kim", "Lin"] });
    groups.setAll("owner", false);
    expect(config.collapsedGroups).toEqual({ status: ["filtered", "A"] });
  });

  it("forgets stale targets on empty results, ungrouping and a new timeline render", () => {
    const { config, groups, changed } = fixture();
    groups.capture("status", []);
    groups.setAll("status", false);
    groups.clear();
    groups.toggle("owner", "Kim", false);
    expect(changed).not.toHaveBeenCalled();
    groups.capture("date", [{ key: "2026-12-12" }, { key: "__uncategorized__" }]);
    groups.setAll("date", true);
    expect(config.collapsedGroups?.date).toEqual(["2026-12-12", "__uncategorized__"]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("uses the clicked arrow direction for Alt/Option, and keeps ordinary clicks local", () => {
    setLocale("en");
    const { config, groups } = fixture();
    const button = { setAttribute: vi.fn() } as unknown as HTMLButtonElement;
    const click = (key: string, altKey: boolean) => {
      bindGroupToggle(button, groups, "status", key, groups.isCollapsed("status", key));
      button.onclick!({ altKey, preventDefault() {}, stopPropagation() {} } as PointerEvent);
    };
    click("B", false);
    expect(config.collapsedGroups?.status).toEqual(["filtered", "A", "B"]);
    click("A", true);
    expect(config.collapsedGroups?.status).toEqual(["filtered"]);
    click("B", true);
    expect(config.collapsedGroups?.status).toEqual(["filtered", "A", "B", "empty"]);
  });

  it.each(["zh-CN", "zh-TW", "en"] as const)("renders localized buttons and correct disabled states in %s", locale => {
    setLocale(locale);
    const { config, groups, changed } = fixture();
    const renderer = new ToolbarRenderer();
    const buttons: { disabled: boolean; onclick: (event: {stopPropagation(): void}) => void; labels: string[] }[] = [];
    const parent = { createDiv: () => ({ createEl: () => {
      const labels: string[] = [];
      const button = { labels, createSpan(opts?: {text: string}) { if (opts) labels.push(opts.text); } };
      buttons.push(button as unknown as typeof buttons[number]);
      return button;
    } }) } as unknown as HTMLElement;
    const render = () => renderer["renderGroupCollapseButtons"](parent, "status", groups);
    render();
    expect(buttons.map(b => b.disabled)).toEqual([false, false]);
    expect(buttons.map(b => b.labels[0])).toEqual([t("group.expandGroups"), t("group.collapseGroups")]);
    expect(buttons[0].labels[0]).not.toContain("group.");
    buttons[1].onclick({ stopPropagation() {} });
    expect(changed).toHaveBeenCalledTimes(1);
    render();
    expect(buttons.slice(2).map(b => b.disabled)).toEqual([false, true]);
    buttons[2].onclick({ stopPropagation() {} });
    expect(config.collapsedGroups?.status).toEqual(["filtered"]);
  });
});

describe("toolbar counts", () => {
  const source = (name: string) => readFileSync(new URL("../../" + name, import.meta.url), "utf8");

  it("defaults on and applies the saved preference to full pages and both embedded block registrations", () => {
    const settings = source("src/settings.ts");
    expect(settings).toContain("showToolbarBadges: true");
    expect(settings).toContain("showToolbarBadges: DEFAULT_SETTINGS.showToolbarBadges");
    expect(source("src/main.ts").match(/\(\) => this.settings.showToolbarBadges !== false/g)).toHaveLength(2);
    expect(source("src/views/DatabaseView.ts")).toContain("settings.showToolbarBadges !== false");
    expect(source("src/views/EmbeddedDatabaseRenderer.ts")).toContain('on("note-database-toolbar-badges-change"');
    expect(settings).toContain('trigger("note-database-toolbar-badges-change")');
  });

  it("hides only counts without restyling buttons or changing pending refresh", () => {
    const css = source("styles.css");
    expect(css).toMatch(/\.db-hide-toolbar-badges \.db-toolbar-badge\s*\{\s*display: none;/);
    expect(css).not.toMatch(/db-hide-toolbar-badges[^{]*\{[^}]*(?:color|background|box-shadow)\s*:/);
    expect(css).not.toMatch(/db-hide-toolbar-badges[^{]*db-database-refresh-badge/);
  });
});
