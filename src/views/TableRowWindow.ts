interface RowBlock {
  spacer: HTMLElement;
  paths: string[];
  render: (path: string, before: HTMLElement) => HTMLElement;
  rows: HTMLElement[];
}

const BLOCK_SIZE = 16;
const ESTIMATED_ROW_HEIGHT = 34;
const BUFFER_PX = 380;

export function tableWindowRange(
  length: number, top: number, bottom: number, bounds: (index: number) => Pick<DOMRect, "top" | "bottom">,
): [number, number] {
  const first = (past: (index: number) => boolean): number => {
    let low = 0;
    let high = length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (past(mid)) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  return [first(i => bounds(i).bottom >= top), first(i => bounds(i).top > bottom)];
}

/**
 * One spacer per offscreen block. Keep the complete logical order, including
 * group limits, independently of the DOM. No detached cells or record values
 * survive eviction. Each body keeps its first row for column keys and Tab.
 */
export class TableRowWindow {
  private readonly blocks: RowBlock[] = [];
  private readonly mounted = new Set<RowBlock>();
  private readonly byPath = new Map<string, RowBlock | null>();
  private readonly bodyPaths = new WeakMap<Element, string[]>();
  private readonly resize: ResizeObserver;
  private frame?: number;
  private disposed = false;
  private printing = false;
  private initialSyncPending = true;

  constructor(
    private readonly root: HTMLElement,
    private readonly win: typeof window,
    private readonly onRowsMounted: () => void,
  ) {
    this.resize = new win.ResizeObserver(this.schedule);
  }

  addBody(body: HTMLElement, paths: string[], render: RowBlock["render"]): void {
    this.bodyPaths.set(body, paths);
    this.resize.observe(body);
    if (!paths.length) return;
    if (!this.byPath.has(paths[0])) this.byPath.set(paths[0], null);
    for (let i = 1; i < paths.length; i += BLOCK_SIZE) {
      const part = paths.slice(i, i + BLOCK_SIZE);
      const spacer = body.ownerDocument.createElement("tr");
      spacer.className = "db-row-placeholder";
      spacer.setAttribute("aria-hidden", "true");
      spacer.style.height = `${part.length * ESTIMATED_ROW_HEIGHT}px`;
      body.appendChild(spacer);
      const block = { spacer, paths: part, render, rows: [] };
      this.blocks.push(block);
      for (const path of part) {
        if (!this.byPath.has(path)) this.byPath.set(path, block);
      }
    }
  }

  paths(body?: Element): string[] {
    return body ? this.bodyPaths.get(body) ?? [] : Array.from(this.byPath.keys());
  }

  connect(): void {
    this.root.addEventListener("scroll", this.schedule, { passive: true });
    this.resize.observe(this.root);
    this.win.addEventListener("beforeprint", this.beforePrint);
    this.win.addEventListener("afterprint", this.afterPrint);
    this.update();
  }

  dispose(): void {
    this.disposed = true;
    this.resize.disconnect();
    this.root.removeEventListener("scroll", this.schedule);
    this.win.removeEventListener("beforeprint", this.beforePrint);
    this.win.removeEventListener("afterprint", this.afterPrint);
    if (this.frame !== undefined) this.win.cancelAnimationFrame(this.frame);
  }

  /** Navigation and viewport restoration can run before a native scroll event. */
  ensure(path: string): void {
    const block = this.byPath.get(path);
    if (!block || this.disposed || !this.root.contains(block.spacer)) return;
    if (this.mount(block)) this.onRowsMounted();
  }

  private readonly schedule = (): void => {
    if (this.disposed || this.frame !== undefined) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = undefined;
      this.update();
    });
  };

  private readonly beforePrint = (): void => {
    this.printing = true;
    this.update();
  };

  private readonly afterPrint = (): void => {
    this.printing = false;
    this.schedule();
  };

  private mount(block: RowBlock): boolean {
    if (block.rows.length) return false;
    block.rows = block.paths.map(path => block.render(path, block.spacer));
    block.spacer.remove();
    this.mounted.add(block);
    return true;
  }

  private bounds(block: RowBlock): Pick<DOMRect, "top" | "bottom"> {
    if (!block.rows.length) return block.spacer.getBoundingClientRect();
    return {
      top: block.rows[0].getBoundingClientRect().top,
      bottom: block.rows[block.rows.length - 1].getBoundingClientRect().bottom,
    };
  }

  private isPinned(row: HTMLElement): boolean {
    return row.contains(row.ownerDocument.activeElement) ||
      row.matches(".is-dragging, .is-new-record-highlight, .is-mobile-target-selected") ||
      !!row.querySelector(".db-cell-editing, .db-cell-popover-editing, .is-fill-source, .is-fill-target");
  }

  private update(): void {
    if (this.disposed || !this.root.isConnected) return;
    const rect = this.root.getBoundingClientRect();
    if (!this.printing && !rect.height) return;
    const [start, end] = this.printing ? [0, this.blocks.length] : tableWindowRange(
      this.blocks.length, rect.top - BUFFER_PX, rect.bottom + BUFFER_PX,
      i => this.bounds(this.blocks[i]),
    );

    // Batch geometry reads before writes. Actual heights account for wrapped
    // text, images, theme overrides and column resizing.
    const keep = new Set(this.blocks.slice(start, end));
    const leaving: Array<[RowBlock, number]> = [];
    for (const block of this.mounted) {
      if (keep.has(block) || block.rows.some(row => this.isPinned(row))) continue;
      const { top, bottom } = this.bounds(block);
      leaving.push([block, bottom - top]);
    }
    for (const [block, height] of leaving) {
      if (height > 0) block.spacer.style.height = `${height}px`;
      block.rows[0].before(block.spacer);
      for (const row of block.rows) row.remove();
      block.rows = [];
      this.mounted.delete(block);
    }
    // The first row of each group is already mounted by TableRenderer. It
    // needs selection state even when no other rows intersect the viewport.
    let changed = this.initialSyncPending && this.byPath.size > 0;
    this.initialSyncPending = false;
    for (const block of keep) if (this.mount(block)) changed = true;
    if (changed) this.onRowsMounted();
  }
}
