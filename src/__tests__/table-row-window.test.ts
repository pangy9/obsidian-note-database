import { expect, it, vi } from "vitest";
import { TableRowWindow, tableWindowRange } from "../views/TableRowWindow";

it("finds intersecting rows across tall cells, group gaps and exact edges", () => {
  const bounds = [{ top: 30, bottom: 64 }, { top: 64, bottom: 270 }, { top: 331, bottom: 365 }];
  const range = (a: number, b: number) => tableWindowRange(bounds.length, a, b, i => bounds[i]);
  expect(range(-30, 0)).toEqual([0, 0]);
  expect(range(64, 64)).toEqual([0, 2]);
  expect(range(100, 130)).toEqual([1, 2]);
  expect(range(271, 330)).toEqual([2, 2]);
  expect(range(300, 365)).toEqual([2, 3]);
  expect(range(370, 400)).toEqual([3, 3]);
  expect(tableWindowRange(0, 0, 100, () => { throw Error("no rows"); })).toEqual([0, 0]);
});

it("does not measure the entire table on each scroll", () => {
  const bounds = vi.fn((i: number) => ({ top: i * 34, bottom: i * 34 + 34 }));
  expect(tableWindowRange(10000, 34001, 34339, bounds)).toEqual([1000, 1010]);
  expect(bounds.mock.calls.length).toBeLessThan(32);
});

// Simulate only geometry, lifecycle events and DOM replacement. A new row must
// always read the current record through render(), including after rollbacks.
function fixture(hidden = false, count = 1) {
  const win = new EventTarget();
  let resize!: () => void;
  let frame: (() => void) | undefined;
  const disconnected = vi.fn();
  const windowApi = Object.assign(win, {
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnected;
    },
    requestAnimationFrame: vi.fn((callback: () => void) => { frame = callback; return 1; }),
    cancelAnimationFrame: vi.fn(() => { frame = undefined; }),
  });
  const records = ["original", "middle", "last"];
  let offset = 0;
  const elements: Row[] = [];
  const doc = { activeElement: null as Row | null, createElement: (): Row => new Row() };
  class Row {
    ownerDocument = doc;
    style = { height: "" };
    path?: string;
    value?: string;
    pinned = "";
    getBoundingClientRect() {
      const top = elements.indexOf(this) * 1000 - offset;
      return { top, bottom: top + 88, height: 88 };
    }
    contains(el: unknown) { return this === el; }
    matches(selector: string) { return !!this.pinned && selector.split(", ").includes(this.pinned); }
    querySelector(selector: string) { return this.matches(selector) ? this : null; }
    setAttribute() {}
    before(row: Row) { elements.splice(elements.indexOf(this), 0, row); }
    remove() { elements.splice(elements.indexOf(this), 1); }
  }
  const asElement = (el: Row) => el as unknown as HTMLElement;
  const root = Object.assign(new EventTarget(), {
    isConnected: true,
    height: hidden ? 0 : 300,
    contains: (el: Row) => elements.includes(el),
    getBoundingClientRect: () => ({ top: 0, bottom: root.height, height: root.height }),
  });
  const mounted = vi.fn();
  const rows = new TableRowWindow(root as unknown as HTMLElement, windowApi as unknown as typeof window, mounted);
  const bodies = records.map((_, i) => {
    const body = { ownerDocument: doc, appendChild: (row: Row) => elements.push(row) } as unknown as HTMLElement;
    // Each group has a permanent first row. Use the same first path to test
    // deduplication across multi-select groups.
    const paths = Array.from({ length: count }, (_, j) => (i * count + j) + ".md");
    rows.addBody(body, ["shared.md", ...paths], (path, spacer) => {
      const row = new Row();
      row.path = path;
      row.value = records[i];
      spacer.before(asElement(row));
      return asElement(row);
    });
    return body;
  });
  rows.connect();
  const flush = () => { const cb = frame; frame = undefined; cb?.(); };
  const scroll = (y: number) => { offset = y; root.dispatchEvent(new Event("scroll")); };
  return { elements, records, doc, root, windowApi, rows, resize, disconnected, flush, scroll, mounted, bodies };
}

it("retains geometry and identity, then remounts fresh values after offscreen changes", () => {
  const { elements, records, scroll, flush, rows, bodies, mounted } = fixture();
  const old = elements[0];
  expect(old.value).toBe("original");
  expect(elements[2].value).toBeUndefined();
  scroll(2000);
  flush();
  expect(elements[0].value).toBeUndefined();
  expect(rows.paths()).toEqual(["shared.md", "0.md", "1.md", "2.md"]);
  expect(rows.paths(bodies[1])).toEqual(["shared.md", "1.md"]);
  expect(elements[0].style.height).toBe("88px");
  expect(elements[2].value).toBe("last");
  records[0] = "optimistic";
  // Keyboard jump before a scroll event. Deleted paths are ignored.
  rows.ensure("deleted.md");
  expect(elements[0].value).toBeUndefined();
  rows.ensure("0.md");
  rows.ensure("0.md");
  expect(elements[0].path).toBe("0.md");
  expect(elements[0].value).toBe("optimistic");
  scroll(1000);
  flush();
  records[0] = "original";
  scroll(0);
  flush();
  expect(elements[0]).not.toBe(old);
  expect(elements[0].value).toBe("original");
  expect(mounted).toHaveBeenCalledTimes(5);
  rows.dispose();
});

it("covers a partial last block and deduplicates only the cross-group order", () => {
  const { rows, elements, bodies, windowApi } = fixture(true, 35);
  expect(rows.paths()).toHaveLength(106);
  expect(rows.paths(bodies[2]).slice(0, 3)).toEqual(["shared.md", "70.md", "71.md"]);
  expect(elements).toHaveLength(9);
  expect(elements[2].style.height).toBe("102px");
  rows.ensure("104.md");
  expect(elements.slice(-3).map(el => el.path)).toEqual(["102.md", "103.md", "104.md"]);
  expect(elements).toHaveLength(11);
  windowApi.dispatchEvent(new Event("beforeprint"));
  expect(elements.map(el => el.path)).toEqual(rows.paths().slice(1));
  rows.dispose();
});

it("syncs selection on permanent first rows even when all groups have just one row", () => {
  const { rows, root, resize, flush, scroll, mounted } = fixture(true, 0);
  expect(mounted).not.toHaveBeenCalled();
  root.height = 300;
  resize();
  flush();
  expect(mounted).toHaveBeenCalledOnce();
  scroll(500);
  flush();
  expect(mounted).toHaveBeenCalledOnce();
  rows.dispose();
});

it.each(["focus", ".db-cell-editing", ".db-cell-popover-editing", ".is-dragging", ".is-fill-source", ".is-fill-target", ".is-mobile-target-selected"])(
  "preserves an offscreen row during %s and releases it afterwards", marker => {
    const { elements, doc, scroll, flush, rows } = fixture();
    const editing = elements[0];
    if (marker === "focus") doc.activeElement = editing;
    else editing.pinned = marker;
    scroll(2000);
    flush();
    expect(elements[0]).toBe(editing);
    doc.activeElement = null;
    editing.pinned = "";
    scroll(1990);
    flush();
    expect(elements[0]).not.toBe(editing);
    rows.dispose();
  },
);

it("rechecks hidden tables, renders for printing, and cancels work on view change", () => {
  const { elements, root, rows, resize, flush, scroll, windowApi, mounted, disconnected } = fixture(true);
  expect(mounted).not.toHaveBeenCalled();
  root.height = 300;
  resize();
  scroll(1000);
  flush();
  expect(windowApi.requestAnimationFrame).toHaveBeenCalledTimes(1);
  expect(elements[1].value).toBe("middle");
  windowApi.dispatchEvent(new Event("beforeprint"));
  expect(elements.map(el => el.value)).toEqual(["original", "middle", "last"]);
  windowApi.dispatchEvent(new Event("afterprint"));
  flush();
  expect(elements[0].value).toBeUndefined();
  scroll(0);
  rows.dispose();
  expect(disconnected).toHaveBeenCalledOnce();
  expect(windowApi.cancelAnimationFrame).toHaveBeenCalledOnce();
  resize();
  scroll(2000);
  windowApi.dispatchEvent(new Event("beforeprint"));
  flush();
  expect(mounted).toHaveBeenCalledTimes(2);
  expect(elements[2].value).toBeUndefined();
});
