import { afterEach, expect, it, vi } from "vitest";
import { TFile, TFolder, type App, type PluginManifest, type TAbstractFile } from "obsidian";
import NoteDatabasePlugin from "../main";
import { clearVaultPropertyCache, getVaultProperties, refreshVaultPropertyCache } from "../data/VaultProperties";

vi.mock("obsidian", () => ({
  TFile: class {}, TFolder: class {}, FileView: class {}, Plugin: class {}, Modal: class {},
  FuzzySuggestModal: class {}, PluginSettingTab: class {}, MarkdownRenderChild: class {},
  MarkdownView: class {}, Notice: class {}, Platform: {}, loadMathJax: vi.fn(), setTooltip: vi.fn(),
  normalizePath: (path: string) => path, getAllTags: () => [],
}));

afterEach(() => {
  clearVaultPropertyCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup(frontmatter: Record<string, unknown> = { amount: 1 }) {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval });
  const file = Object.assign(new TFile(), { extension: "md", path: "note.md", stat: { mtime: 1, size: 1 } });
  const getMarkdownFiles = vi.fn(() => [file]);
  const getFileCache = () => ({ frontmatter });
  // Exercise the plugin’s property listeners separately from DataSource’s earlier link listeners.
  const events = new Map<string, (file: TAbstractFile, oldPath?: string) => void>();
  const on = (key: string, fn: (file: TAbstractFile, oldPath?: string) => void) => events.set(key, fn);
  const onLayoutReady = vi.fn();
  const app = {
    vault: { on, getMarkdownFiles, getAbstractFileByPath: () => file },
    metadataCache: { on, getFileCache },
    workspace: { on, onLayoutReady, getActiveFile: () => null, getLeavesOfType: () => [] },
  } as unknown as App;
  const plugin = Object.assign(new NoteDatabasePlugin(app, {} as PluginManifest), {
    app, manifest: { version: "test" }, loadData: async () => ({ lastChangelogVersion: "test", language: "en" }),
    addRibbonIcon: () => ({ style: {}, addClass: vi.fn(), setAttribute: vi.fn() }),
    registerHoverLinkSource: vi.fn(), addSettingTab: vi.fn(), registerEvent: vi.fn(),
    register: vi.fn(), registerInterval: vi.fn(), addCommand: vi.fn(), registerDomEvent: vi.fn(),
    registerView: vi.fn(), registerMarkdownCodeBlockProcessor: vi.fn(),
  });
  await plugin.onload();
  return { app, getMarkdownFiles, events, ready: onLayoutReady.mock.calls[0][0] as () => void };
}

it("defers property warmup until layout and coalesces metadata refreshes", async () => {
  const h = await setup();
  expect(h.getMarkdownFiles).not.toHaveBeenCalled();
  h.ready();
  h.events.get("changed")!(Object.assign(new TFile(), { extension: "md" }));
  vi.advanceTimersByTime(300);
  expect(h.getMarkdownFiles).toHaveBeenCalledTimes(2); // computed targets and property cache
  expect(getVaultProperties(h.app)).toEqual([{ key: "amount", type: "number" }]);
  expect(h.getMarkdownFiles).toHaveBeenCalledTimes(2);
});

it("supports an early picker after reload without returning the previous session's properties", async () => {
  const first = await setup();
  refreshVaultPropertyCache(first.app);
  const next = await setup({ title: "New" });
  expect(getVaultProperties(next.app)).toEqual([{ key: "title", type: "text" }]);
  expect(next.getMarkdownFiles).toHaveBeenCalledTimes(1);
});

it("skips attachment-only property refreshes but keeps folders and both directions of Markdown renames", async () => {
  const h = await setup();
  const attachment = Object.assign(new TFile(), { extension: "png" });
  const note = Object.assign(new TFile(), { extension: "md" });
  for (const event of ["create", "delete", "rename"]) h.events.get(event)!(attachment, "old.png");
  vi.advanceTimersByTime(300);
  expect(h.getMarkdownFiles).not.toHaveBeenCalled();
  for (const [event, file, oldPath] of [
    ["rename", attachment, "old.md"], ["rename", note, "old.png"],
    ["create", note], ["delete", note], ["delete", new TFolder()],
  ] as const) {
    h.getMarkdownFiles.mockClear();
    h.events.get(event)!(file, oldPath);
    vi.advanceTimersByTime(300);
    expect(h.getMarkdownFiles).toHaveBeenCalledTimes(1);
  }
});
