import { describe, expect, it } from "vitest";
import { parseInlineMarkdown } from "../data/InlineMarkdown";

describe("Zotero item navigation in Markdown fields", () => {
  it.each([
    "obsidian://open?vault=Demo",
    "mailto:reader@example.org",
    "x-example://open/document/1",
    "zotero://select/library/items/4IJ65W39",
    "zotero://open-pdf/groups/123/items/J5FL79UT?page=4",
  ])("preserves the external target %s", target => {
    const field = `[本机 Zotero 条目](${target})`;
    expect(parseInlineMarkdown(field)).toMatchObject([{ type: "link", target, external: true }]);
  });

  it.each(["data:text/html,payload", "javascript:alert(1)"])("ignores %s", target => {
    expect(parseInlineMarkdown(`[link](${target})`)).toBeNull();
  });
});
