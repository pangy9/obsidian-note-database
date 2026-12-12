import { afterEach, expect, it, vi } from "vitest";
import { type App, TFile } from "obsidian";
import { DataSource } from "../data/DataSource";

vi.mock("obsidian", () => ({
  TFile: class {}, TFolder: class {}, normalizePath: (s: string) => s, Notice: class {}, parseYaml: () => ({}),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("ignores PDF content events without hiding pending Markdown edits or attachment link changes", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const events = new Map<string, (file: TFile, oldPath?: string) => void>();
  const on = (key: string, fn: (file: TFile, oldPath?: string) => void) => {
    events.set(key, fn);
    return { offref: () => events.delete(key) };
  };
  const pdf = Object.assign(new TFile(), { path: "paper.pdf", extension: "pdf" });
  const note = Object.assign(new TFile(), { path: "note.md", extension: "md", stat: { size: 23, mtime: 1, ctime: 1 } });
  const getMarkdownFiles = vi.fn(() => [note]);
  const read = vi.fn(async () => "Note with ![[paper.pdf]]");
  const source = new DataSource({
    vault: { on, getMarkdownFiles, getAbstractFileByPath: (p: string) => p === note.path ? note : pdf, adapter: { read } },
    metadataCache: { on, getFileCache: () => ({ frontmatter: {} }) },
  } as unknown as App);
  const changed = vi.fn();
  source.onDataChanged(changed);
  source.startListening();
  try {
    events.get("modify")!(pdf);
    events.get("changed")!(pdf);
    await vi.advanceTimersByTimeAsync(500);
    expect(getMarkdownFiles).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();

    events.get("modify")!(note);
    events.get("changed")!(note);
    vi.advanceTimersByTime(60);
    for (let i = 0; i < 100; i++) events.get("modify")!(pdf);
    vi.advanceTimersByTime(20);
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      changes: [expect.objectContaining({ kind: "changed", path: note.path, origin: "external" })],
    });

    // Let the independent disk reconciliation of note.md publish its batch.
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledExactlyOnceWith(note.path);
    changed.mockClear();

    events.get("create")!(pdf);
    events.get("rename")!(pdf, "old.pdf");
    events.get("delete")!(pdf);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledExactlyOnceWith(note.path);
    expect(changed).toHaveBeenCalledExactlyOnceWith({
      changes: [
        expect.objectContaining({ kind: "created", path: pdf.path }),
        expect.objectContaining({ kind: "renamed", path: pdf.path, oldPath: "old.pdf" }),
        expect.objectContaining({ kind: "deleted", path: pdf.path }),
      ],
    });
  } finally {
    source.destroy();
  }
});
