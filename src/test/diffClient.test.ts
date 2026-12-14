import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const MEDIA_ROOT = path.join(__dirname, "..", "..", "media");
const GEOMETRY_SOURCE = fs.readFileSync(path.join(MEDIA_ROOT, "diffGeometry.js"), "utf8");
/** The scripts of the page in its order, without the tooltips; they share one global scope. */
const CLIENT_SOURCE = [GEOMETRY_SOURCE, ...["overviewRuler.js", "codeCells.js", "diff.js"].map((name) => fs.readFileSync(path.join(MEDIA_ROOT, name), "utf8"))].join("\n");

interface Anchor {
  readonly base: number;
  readonly result: number;
}

interface ClientBlock {
  readonly kind: string;
  readonly base: readonly [number, number];
  readonly result: readonly [number, number];
}

type Side = "base" | "result";

interface Viewport {
  readonly top: number;
  readonly height: number;
  readonly max: number;
}

/** The pure geometry `diffGeometry.js` defines at top level. */
interface DiffGeometry {
  buildAnchors(blocks: readonly ClientBlock[], baseLineCount: number, resultLineCount: number): Anchor[];
  mapLine(anchors: readonly Anchor[], line: number, from: Side, to: Side): number;
  syncedScrollTop(
    anchors: readonly Anchor[],
    from: Side,
    to: Side,
    source: Viewport,
    target: Omit<Viewport, "top">,
    lineHeight: number,
  ): number;
  connectorPath(width: number, leftTop: number, leftBottom: number, rightTop: number, rightBottom: number): string;
  isBandVisible(top: number, bottom: number, height: number): boolean;
  neighbourBlock(blocks: readonly ClientBlock[], side: Side, line: number, direction: 1 | -1): number;
  alignedRowHeights(anchors: readonly Anchor[], heights: Record<Side, readonly number[]>): Record<Side, number[]>;
  rowOffsets(heights: readonly number[]): number[];
  offsetOfLine(offsets: readonly number[], line: number): number;
  lineAtOffset(offsets: readonly number[], offset: number): number;
}

function loadGeometry(): DiffGeometry {
  const context: Record<string, unknown> = {};
  vm.runInNewContext(GEOMETRY_SOURCE, context);
  return context as unknown as DiffGeometry;
}

// base:   0 1 [2 3 deleted] 4 5 [6→ added 6..9) 6 7 [8 modified →] ...
const BLOCKS: readonly ClientBlock[] = [
  { kind: "deleted", base: [2, 4], result: [2, 2] },
  { kind: "added", base: [6, 6], result: [4, 7] },
  { kind: "modified", base: [8, 9], result: [9, 12] },
];
const BASE_LINES = 12;
const RESULT_LINES = 15;
/** The page number the renderer stamps on `#diff`, which every message carries back. */
const PAGE = 3;

describe("diff client geometry", () => {
  const geometry = loadGeometry();
  const anchors = geometry.buildAnchors(BLOCKS, BASE_LINES, RESULT_LINES);

  it("anchors the start, both edges of every block, and the end", () => {
    expect(anchors).toEqual([
      { base: 0, result: 0 },
      { base: 2, result: 2 },
      { base: 4, result: 2 },
      { base: 6, result: 4 },
      { base: 6, result: 7 },
      { base: 8, result: 9 },
      { base: 9, result: 12 },
      { base: 12, result: 15 },
    ]);
  });

  it("maps unchanged lines one to one, shifted by the blocks above", () => {
    expect(geometry.mapLine(anchors, 1, "base", "result")).toBe(1);
    expect(geometry.mapLine(anchors, 5, "base", "result")).toBe(3);
    expect(geometry.mapLine(anchors, 10.5, "base", "result")).toBe(13.5);
    expect(geometry.mapLine(anchors, 13.5, "result", "base")).toBe(10.5);
  });

  it("maps inside a block proportionally between its edges", () => {
    expect(geometry.mapLine(anchors, 8.5, "base", "result")).toBe(10.5);
    expect(geometry.mapLine(anchors, 10.5, "result", "base")).toBe(8.5);
  });

  it("collapses a block onto the thin line of the side where it is empty", () => {
    expect(geometry.mapLine(anchors, 3, "base", "result")).toBe(2);
    expect(geometry.mapLine(anchors, 5.5, "result", "base")).toBe(6);
  });

  it("continues one to one past either end", () => {
    expect(geometry.mapLine(anchors, 14, "base", "result")).toBe(17);
    expect(geometry.mapLine(anchors, -1, "base", "result")).toBe(-1);
  });

  it("aligns the viewport centres and pins both ends", () => {
    const lineHeight = 20;
    const target = { height: 100, max: 200 };

    // Centre at base line 5 (100px) ↔ result line 3 (60px) → top 10.
    expect(geometry.syncedScrollTop(anchors, "base", "result", { top: 50, height: 100, max: 140 }, target, lineHeight))
      .toBe(10);
    expect(geometry.syncedScrollTop(anchors, "base", "result", { top: 0, height: 100, max: 140 }, target, lineHeight))
      .toBe(0);
    expect(geometry.syncedScrollTop(anchors, "base", "result", { top: 140, height: 100, max: 140 }, target, lineHeight))
      .toBe(200);
  });

  it("clamps a synced offset into the target's scroll range", () => {
    const top = geometry.syncedScrollTop(
      anchors,
      "result",
      "base",
      { top: 10, height: 100, max: 500 },
      { height: 100, max: 140 },
      20,
    );

    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThanOrEqual(140);
  });

  it("draws a ribbon of two S-curves joining both block edges", () => {
    expect(geometry.connectorPath(40, 10, 50, 30, 30)).toBe(
      "M0,10 C20,10 20,30 40,30 L40,30 C20,30 20,50 0,50 Z",
    );
  });

  it("treats bands touching the strip as visible", () => {
    expect(geometry.isBandVisible(-20, 0, 100)).toBe(true);
    expect(geometry.isBandVisible(100, 120, 100)).toBe(true);
    expect(geometry.isBandVisible(-20, -1, 100)).toBe(false);
    expect(geometry.isBandVisible(101, 120, 100)).toBe(false);
  });

  it("finds the next and previous block relative to a line, skipping the one at it", () => {
    expect(geometry.neighbourBlock(BLOCKS, "result", 0, 1)).toBe(0);
    expect(geometry.neighbourBlock(BLOCKS, "result", 2, 1)).toBe(1);
    expect(geometry.neighbourBlock(BLOCKS, "result", 4, -1)).toBe(0);
    expect(geometry.neighbourBlock(BLOCKS, "result", 9, 1)).toBe(-1);
    expect(geometry.neighbourBlock(BLOCKS, "result", 2, -1)).toBe(-1);
  });

  it("levels the rows that correspond one to one, unchanged lines and equal-length blocks, at the taller height", () => {
    const blocks: ClientBlock[] = [
      { kind: "modified", base: [1, 2], result: [1, 2] },
      { kind: "added", base: [3, 3], result: [3, 5] },
    ];
    const pairedAnchors = geometry.buildAnchors(blocks, 4, 6);

    const heights = geometry.alignedRowHeights(pairedAnchors, {
      base: [20, 60, 20, 20],
      result: [40, 20, 20, 80, 20, 20],
    });

    expect(heights).toEqual({ base: [40, 60, 20, 20], result: [40, 60, 20, 80, 20, 20] });
  });

  it("leaves the rows of blocks with different lengths at their own heights", () => {
    const heights = geometry.alignedRowHeights(anchors, {
      base: Array.from({ length: BASE_LINES }, (_, line) => (line === 8 ? 60 : 20)),
      result: Array.from({ length: RESULT_LINES }, (_, line) => (line === 10 ? 40 : 20)),
    });

    expect(heights.base[8]).toBe(60);
    expect(heights.result.slice(9, 12)).toEqual([20, 40, 20]);
  });

  it("converts between fractional lines and offsets over rows of different heights", () => {
    const offsets = geometry.rowOffsets([20, 60, 20]);

    expect(offsets).toEqual([0, 20, 80, 100]);
    expect(geometry.offsetOfLine(offsets, 1.5)).toBe(50);
    expect(geometry.offsetOfLine(offsets, 3)).toBe(100);
    expect(geometry.lineAtOffset(offsets, 50)).toBe(1.5);
    expect(geometry.lineAtOffset(offsets, 80)).toBe(2);
  });

  it("clamps lines and offsets beyond either end to the rows' edges", () => {
    const offsets = geometry.rowOffsets([20, 60, 20]);

    expect(geometry.offsetOfLine(offsets, -1)).toBe(0);
    expect(geometry.offsetOfLine(offsets, 5)).toBe(100);
    expect(geometry.lineAtOffset(offsets, -10)).toBe(0);
    expect(geometry.lineAtOffset(offsets, 150)).toBe(3);
  });

  it("places every line of a side without rows, such as a deleted file's right side, at the top", () => {
    const offsets = geometry.rowOffsets([]);

    expect(geometry.offsetOfLine(offsets, 0)).toBe(0);
    expect(geometry.lineAtOffset(offsets, 0)).toBe(0);
    expect(geometry.lineAtOffset(offsets, 30)).toBe(0);
  });
});

// ------------------------------------------------- webview wiring

interface FakeEventInit {
  readonly key?: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  /** A `message` event's data. */
  readonly data?: unknown;
  /** A pointer event's fields. */
  readonly clientY?: number;
  readonly button?: number;
  readonly pointerId?: number;
  /** The element under the pointer. */
  readonly target?: unknown;
}

type Listener = (event: FakeEventInit & { preventDefault(): void; stopPropagation(): void }) => void;

/** What the listeners did with a fired event. */
interface FiredEvent {
  readonly isDefaultPrevented: boolean;
  /** Stopped before it bubbles up to the window, where VS Code's webview host forwards keys to the workbench. */
  readonly isPropagationStopped: boolean;
}

/** A pane's `.line`: one 20px row unless the page wraps lines, then `wrappedHeight`; counts its measurements. */
class FakeRow {
  readonly style: Record<string, string> = {};
  measurements = 0;

  constructor(
    private readonly diff: FakeElement,
    public wrappedHeight: number,
  ) {}

  getBoundingClientRect(): { height: number } {
    this.measurements++;
    return { height: this.diff.classList.contains("is-wrapping") ? this.wrappedHeight : 20 };
  }
}

/** Scroll offsets clamp to the scrollable range, as in a browser. */
class FakeElement {
  private top = 0;
  scrollLeft = 0;
  clientHeight = 100;
  scrollHeight = 400;
  clientWidth = 40;
  disabled = false;
  checked = false;
  hidden = false;
  textContent = "";
  className = "";
  /** How often `replaceChildren` redrew the element. */
  redraws = 0;
  /** The pointer a ruler captured. */
  capturedPointer: number | null = null;
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly attributes: Record<string, string> = {};
  private readonly classes = new Set<string>();
  readonly classList = {
    contains: (name: string): boolean => this.classes.has(name),
    toggle: (name: string, force: boolean): void => {
      if (force) {
        this.classes.add(name);
      } else {
        this.classes.delete(name);
      }
    },
  };
  children: unknown[] = [];
  /** A scroller's `.line` rows. */
  rows: FakeRow[] = [];
  /** A scroller's `.code` cells. */
  cells: { innerHTML: string }[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  get scrollTop(): number {
    return this.top;
  }

  set scrollTop(value: number) {
    this.top = Math.min(Math.max(value, 0), this.scrollHeight - this.clientHeight);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  fire(type: string, init: FakeEventInit = {}): FiredEvent {
    let isDefaultPrevented = false;
    let isPropagationStopped = false;
    for (const listener of this.listeners.get(type) ?? []) {
      listener({
        ...init,
        preventDefault: () => (isDefaultPrevented = true),
        stopPropagation: () => (isPropagationStopped = true),
      });
    }
    return { isDefaultPrevented, isPropagationStopped };
  }

  querySelector(): { getBoundingClientRect(): { height: number } } {
    return { getBoundingClientRect: () => ({ height: 20 }) };
  }

  querySelectorAll(selector: string): unknown[] {
    return selector === ".code" ? this.cells : this.rows;
  }

  replaceChildren(...children: unknown[]): void {
    this.children = children;
    this.redraws++;
  }

  append(...children: unknown[]): void {
    this.children.push(...children);
  }

  /** The element's box in the page; the overview ruler sits at the top. */
  getBoundingClientRect(): { top: number; height: number } {
    return { top: 0, height: this.clientHeight };
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointer = pointerId;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
}

interface Harness {
  readonly elements: Record<string, FakeElement>;
  readonly document: FakeElement;
  /** Receives the messages the host posts. */
  readonly window: FakeElement;
  readonly messages: unknown[];
  readonly rows: Record<Side, FakeRow[]>;
  /** What the script last saved with `setState`, as VS Code keeps it across re-renders. */
  savedState(): unknown;
  flushFrames(): void;
}

interface ClientStart {
  readonly title?: string;
  /** Webview state left by an earlier render of the same panel. */
  readonly state?: unknown;
  /** Published when the diff belongs to a list of changed files. */
  readonly files?: { readonly hasPrevious: boolean; readonly hasNext: boolean };
  readonly startAt?: "first" | "last";
  /** Rows taller than one line once wrapped, by side and line; every other row stays 20px. */
  readonly wrappedHeights?: Partial<Record<Side, Record<number, number>>>;
}

function startClient(blocks: readonly ClientBlock[] = BLOCKS, start: ClientStart = {}): Harness {
  const ids = [
    "diff",
    "scroll-base",
    "scroll-result",
    "connectors",
    "prev",
    "next",
    "open-native",
    "wrap-lines",
    "status",
    "file-step",
    "current-base",
    "current-result",
    "base-styles",
    "result-styles",
    "overview",
    // The renderer writes no change number when there are no differences.
    ...(blocks.length > 0 ? ["current-number"] : []),
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new FakeElement()]));
  elements["current-base"].hidden = true;
  elements["current-result"].hidden = true;
  elements.diff.dataset.diff = JSON.stringify({ blocks, baseLineCount: BASE_LINES, resultLineCount: RESULT_LINES });
  elements.diff.dataset.page = String(PAGE);
  if (start.files) {
    elements.diff.dataset.files = JSON.stringify(start.files);
  }
  if (start.startAt) {
    elements.diff.dataset.startAt = start.startAt;
  }
  const rowsOf = (side: Side, lineCount: number): FakeRow[] =>
    Array.from({ length: lineCount }, (_, line) => new FakeRow(elements.diff, start.wrappedHeights?.[side]?.[line] ?? 20));
  const rows = { base: rowsOf("base", BASE_LINES), result: rowsOf("result", RESULT_LINES) };
  elements["scroll-base"].rows = rows.base;
  elements["scroll-result"].rows = rows.result;
  elements["scroll-base"].cells = rows.base.map(() => ({ innerHTML: "plain" }));
  elements["scroll-result"].cells = rows.result.map(() => ({ innerHTML: "plain" }));
  const document = Object.assign(new FakeElement(), {
    title: start.title ?? "app.ts (a ↔ b)",
    getElementById: (id: string) => elements[id] ?? null,
    createElementNS: () => new FakeElement(),
    createElement: () => new FakeElement(),
  });
  const messages: unknown[] = [];
  let frames: (() => void)[] = [];
  let state = start.state;
  const window = Object.assign(new FakeElement(), { getSelection: () => null });

  vm.runInNewContext(CLIENT_SOURCE, {
    document,
    window,
    acquireVsCodeApi: () => ({
      postMessage: (message: unknown) => messages.push(message),
      getState: () => state,
      setState: (next: unknown) => (state = next),
    }),
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    // Looked up on every call, so fake timers installed by a test apply.
    setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  });

  return {
    elements,
    document,
    window,
    messages,
    rows,
    savedState: () => state,
    flushFrames: () => {
      const pending = frames;
      frames = [];
      pending.forEach((callback) => callback());
    },
  };
}

/** The rows `[start, end)` the current-change marker of `side` covers; null while it is hidden. */
function markedRows(elements: Record<string, FakeElement>, side: Side): [number, number] | null {
  const marker = elements[`current-${side}`];
  if (marker.hidden) {
    return null;
  }
  const rows = (value: string | undefined) => Number(/^calc\((\d+) \* var\(--row-height\)\)$/.exec(value ?? "")?.[1]);
  const start = rows(marker.style.top);
  return [start, start + rows(marker.style.height)];
}

describe("diff client wiring", () => {
  it("announces readiness once and asks for the native diff on request", () => {
    const { elements, messages } = startClient();

    elements["open-native"].fire("click");

    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openNative", page: PAGE }]);
  });

  it("starts at the first difference and steps with F7 and Shift+F7", () => {
    const { elements, document } = startClient();
    const result = elements["scroll-result"];

    // Navigation puts a block's first line a quarter of the viewport (25px) from the top.
    expect(result.scrollTop).toBe(2 * 20 - 25);

    document.fire("keydown", { key: "F7" });
    expect(result.scrollTop).toBe(4 * 20 - 25);

    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(result.scrollTop).toBe(2 * 20 - 25);
  });

  it("steps onto blocks near the end that cannot scroll any further", () => {
    const nearEnd: ClientBlock[] = [
      { kind: "modified", base: [2, 3], result: [2, 3] },
      { kind: "modified", base: [17, 18], result: [17, 18] },
      { kind: "modified", base: [19, 20], result: [19, 20] },
    ];
    const { elements, document } = startClient(nearEnd);
    const result = elements["scroll-result"];

    document.fire("keydown", { key: "F7" });
    expect(result.scrollTop).toBe(300);
    expect(markedRows(elements, "result")).toEqual([17, 18]);

    document.fire("keydown", { key: "F7" });
    expect(result.scrollTop).toBe(300);
    expect(markedRows(elements, "result")).toEqual([19, 20]);

    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(result.scrollTop).toBe(2 * 20 - 25);
    expect(markedRows(elements, "result")).toEqual([2, 3]);
  });

  it("starts at the top when the first difference is near it", () => {
    const { elements } = startClient([{ kind: "added", base: [0, 0], result: [0, 2] }]);

    expect(elements["scroll-result"].scrollTop).toBe(0);
  });

  it("navigates from wherever the user scrolled to", () => {
    const { elements, document } = startClient();
    const result = elements["scroll-result"];
    result.scrollTop = 200;

    // The navigation line is (200 + 25) / 20 = 11.25, so the previous block starts at result line 9.
    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(result.scrollTop).toBe(9 * 20 - 25);
  });

  it("disables navigation when there are no differences", () => {
    const { elements } = startClient([]);

    expect(elements.prev.disabled).toBe(true);
    expect(elements.next.disabled).toBe(true);
  });

  it("ignores horizontal-only scrolling", () => {
    const { elements } = startClient();
    const base = elements["scroll-base"];
    const result = elements["scroll-result"];
    result.scrollTop = 120;

    base.fire("scroll");

    expect(result.scrollTop).toBe(120);
  });

  it("follows a user scroll in the other pane without echoing it back", () => {
    const { elements } = startClient();
    const base = elements["scroll-base"];
    const result = elements["scroll-result"];

    base.scrollTop = 50;
    base.fire("scroll");
    expect(result.scrollTop).toBe(10);

    result.fire("scroll");
    expect(base.scrollTop).toBe(50);
  });

  it("redraws visible connectors on the next frame", () => {
    const { elements, flushFrames } = startClient();

    flushFrames();

    expect(elements.connectors.children.length).toBeGreaterThan(0);
  });

  it("restores both panes after a re-render of the same comparison instead of jumping to the first difference", () => {
    const before = startClient();
    before.elements["scroll-base"].scrollTop = 120;
    before.elements["scroll-result"].scrollTop = 80;
    before.elements["scroll-result"].fire("scroll");

    const after = startClient(BLOCKS, { state: before.savedState() });

    expect(after.elements["scroll-base"].scrollTop).toBe(120);
    expect(after.elements["scroll-result"].scrollTop).toBe(80);
  });

  it("starts at the first difference when the saved offsets belong to another comparison", () => {
    const before = startClient();
    before.elements["scroll-result"].scrollTop = 200;
    before.elements["scroll-result"].fire("scroll");

    const after = startClient(BLOCKS, { title: "util.ts (a ↔ b)", state: before.savedState() });

    expect(after.elements["scroll-result"].scrollTop).toBe(2 * 20 - 25);
  });

  it("does not sync one restored pane into the other", () => {
    const before = startClient();
    before.elements["scroll-base"].scrollTop = 120;
    before.elements["scroll-result"].scrollTop = 80;
    before.elements["scroll-result"].fire("scroll");
    const after = startClient(BLOCKS, { state: before.savedState() });

    after.elements["scroll-base"].fire("scroll");
    after.elements["scroll-result"].fire("scroll");

    expect(after.elements["scroll-base"].scrollTop).toBe(120);
    expect(after.elements["scroll-result"].scrollTop).toBe(80);
  });
});

describe("diff client current change", () => {
  it("marks the first change on both sides when a file opens", () => {
    const { elements } = startClient();

    expect(markedRows(elements, "base")).toEqual([2, 4]);
    expect(markedRows(elements, "result")).toEqual([2, 2]);
    expect(elements["current-result"].classList.contains("is-empty")).toBe(true);
    expect(elements["current-base"].classList.contains("is-empty")).toBe(false);
  });

  it("moves the mark with F7 and Shift+F7", () => {
    const { elements, document } = startClient();

    document.fire("keydown", { key: "F7" });
    expect(markedRows(elements, "base")).toEqual([6, 6]);
    expect(markedRows(elements, "result")).toEqual([4, 7]);

    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(markedRows(elements, "result")).toEqual([2, 2]);
  });

  it("marks the last change of a file opened at its last change", () => {
    const { elements } = startClient(BLOCKS, { startAt: "last" });

    expect(markedRows(elements, "base")).toEqual([8, 9]);
    expect(markedRows(elements, "result")).toEqual([9, 12]);
  });

  it("keeps the mark on the last change when F7 finds no further one", () => {
    const { elements, document } = startClient(BLOCKS, { startAt: "last" });

    document.fire("keydown", { key: "F7" });

    expect(markedRows(elements, "result")).toEqual([9, 12]);
  });

  it("keeps an empty range's bar inside the pane at its first and last line", () => {
    const atEdges: ClientBlock[] = [
      { kind: "deleted", base: [0, 2], result: [0, 0] },
      { kind: "added", base: [12, 12], result: [13, 15] },
    ];
    const { elements, document } = startClient(atEdges);
    const result = elements["current-result"];
    const base = elements["current-base"];

    expect(result.classList.contains("at-top")).toBe(true);
    expect(result.classList.contains("at-bottom")).toBe(false);

    document.fire("keydown", { key: "F7" });

    expect(base.classList.contains("at-bottom")).toBe(true);
    expect(base.classList.contains("at-top")).toBe(false);
    expect(result.classList.contains("at-top")).toBe(false);
  });

  it("spans the visible width of each pane, following sideways scrolling", () => {
    const { elements } = startClient();
    expect(elements["current-result"].style.left).toBe("0px");
    expect(elements["current-base"].style.width).toBe("40px");

    elements["scroll-result"].scrollLeft = 30;
    elements["scroll-result"].fire("scroll");

    expect(elements["current-result"].style.left).toBe("30px");
    expect(elements["current-result"].style.width).toBe("40px");
    expect(elements["current-base"].style.left).toBe("0px");
  });

  it("steps from the marked change while it is in view, not from the viewport", () => {
    const nearEnd: ClientBlock[] = [
      { kind: "modified", base: [2, 3], result: [2, 3] },
      { kind: "modified", base: [17, 18], result: [17, 18] },
      { kind: "modified", base: [19, 20], result: [19, 20] },
    ];
    const { elements, document } = startClient(nearEnd);
    const result = elements["scroll-result"];
    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });

    // Rows 14-19 in view, the marked block 19-20 at the bottom edge.
    result.scrollTop = 280;
    result.fire("scroll");
    document.fire("keydown", { key: "F7" });
    expect(markedRows(elements, "result")).toEqual([19, 20]);

    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(markedRows(elements, "result")).toEqual([17, 18]);
  });

  it("marks nothing after restoring a re-render's scroll offsets", () => {
    const before = startClient();
    before.elements["scroll-result"].scrollTop = 80;
    before.elements["scroll-result"].fire("scroll");

    const after = startClient(BLOCKS, { state: before.savedState() });

    expect(markedRows(after.elements, "result")).toBeNull();
    expect(markedRows(after.elements, "base")).toBeNull();
  });

  it("numbers the marked change in the status as F7, Shift+F7 and the buttons move it", () => {
    const { elements, document } = startClient();
    const currentNumber = elements["current-number"];
    expect(currentNumber.textContent).toBe("1");

    document.fire("keydown", { key: "F7" });
    expect(currentNumber.textContent).toBe("2");

    elements.next.fire("click");
    expect(currentNumber.textContent).toBe("3");

    elements.prev.fire("click");
    expect(currentNumber.textContent).toBe("2");

    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(currentNumber.textContent).toBe("1");
  });

  it("keeps the number when there is no further change to go to", () => {
    const { elements, document } = startClient(BLOCKS, { startAt: "last" });
    expect(elements["current-number"].textContent).toBe("3");

    document.fire("keydown", { key: "F7" });
    elements.next.fire("click");

    expect(elements["current-number"].textContent).toBe("3");
  });

  it("numbers the change stepped to from wherever the user scrolled", () => {
    const { elements, document } = startClient();
    elements["scroll-result"].scrollTop = 200;
    elements["scroll-result"].fire("scroll");

    document.fire("keydown", { key: "F7", shiftKey: true });

    expect(elements["current-number"].textContent).toBe("3");
  });

  it("shows a dash for the number after restoring a re-render's scroll offsets", () => {
    const before = startClient();
    before.elements["scroll-result"].scrollTop = 80;
    before.elements["scroll-result"].fire("scroll");

    const after = startClient(BLOCKS, { state: before.savedState() });
    expect(after.elements["current-number"].textContent).toBe("–");

    after.document.fire("keydown", { key: "F7" });
    expect(after.elements["current-number"].textContent).toBe("3");
  });

  it("restores a re-render of a diff without differences", () => {
    const before = startClient([]);
    before.elements["scroll-result"].fire("scroll");

    const after = startClient([], { state: before.savedState() });

    expect(after.messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("outlines the current change's ribbon", () => {
    const { elements, flushFrames } = startClient();

    flushFrames();

    const classes = (elements.connectors.children as FakeElement[]).map((path) => path.attributes.class);
    // The third block is below the 100px viewport, so it has no ribbon.
    expect(classes).toEqual(["conn conn-deleted conn-current", "conn conn-added"]);
  });
});

describe("diff client recoloring", () => {
  const recolor = (page: number): object => ({
    type: "recolor",
    page,
    panes: [
      { pane: "base", styles: "base rules", lines: [] },
      { pane: "result", styles: "result rules", lines: [{ line: 14, html: "<span>coloured</span>" }] },
    ],
  });

  it("colours the lines in place, keeping the scroll offset and the marked change", () => {
    const { elements, document, window, messages } = startClient();
    document.fire("keydown", { key: "F7" });
    const { scrollTop } = elements["scroll-result"];
    const marked = markedRows(elements, "result");

    window.fire("message", { data: recolor(PAGE) });

    expect(elements["scroll-result"].cells.map((cell) => cell.innerHTML)).toEqual([...Array<string>(14).fill("plain"), "<span>coloured</span>"]);
    expect([elements["base-styles"].textContent, elements["result-styles"].textContent]).toEqual(["base rules", "result rules"]);
    expect(elements["scroll-result"].scrollTop).toBe(scrollTop);
    expect(markedRows(elements, "result")).toEqual(marked);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("ignores colours meant for a page it replaced", () => {
    const { elements, window } = startClient();

    window.fire("message", { data: recolor(PAGE - 1) });

    expect(elements["scroll-result"].cells[14].innerHTML).toBe("plain");
  });

  it("lays wrapped rows out again, as bold text may wrap differently, keeping the line at the top", () => {
    const { elements, rows, window } = startClient();
    const result = elements["scroll-result"];
    elements["wrap-lines"].checked = true;
    elements["wrap-lines"].fire("change");
    result.scrollTop = 5 * 20;
    rows.result[0].wrappedHeight = 60;

    window.fire("message", { data: recolor(PAGE) });

    expect(result.scrollTop).toBe(60 + 4 * 20);
  });

  it("measures no row while lines do not wrap", () => {
    const { rows, window } = startClient();

    window.fire("message", { data: recolor(PAGE) });

    expect(rows.result.every((row) => row.measurements === 0)).toBe(true);
  });
});

describe("diff client file steps", () => {
  const BOTH_FILES = { hasPrevious: true, hasNext: true } as const;
  const NEXT_HINT = "Press F7 again to go to the next file";
  const PREVIOUS_HINT = "Press Shift+F7 again to go to the previous file";
  const OPENING_NEXT_HINT = "Opening the next file…";
  const OPENING_PREVIOUS_HINT = "Opening the previous file…";
  /** How long a hint waits for the same key again. */
  const STEP_WINDOW_MS = 2_500;

  afterEach(() => vi.useRealTimers());

  /** Steps to the last block of {@link BLOCKS}, which can still scroll. */
  function startAtLastBlock(start: ClientStart = { files: BOTH_FILES }): Harness {
    const harness = startClient(BLOCKS, start);
    harness.document.fire("keydown", { key: "F7" });
    harness.document.fire("keydown", { key: "F7" });
    expect(harness.elements["scroll-result"].scrollTop).toBe(9 * 20 - 25);
    return harness;
  }

  it("offers the next file on F7 at the last change without opening it", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
    expect(elements["scroll-result"].scrollTop).toBe(9 * 20 - 25);
  });

  it("opens the next file when F7 is pressed again within the hint's time", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
    vi.advanceTimersByTime(STEP_WINDOW_MS - 1);
    document.fire("keydown", { key: "F7" });

    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "next", page: PAGE }]);
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
  });

  it("hides the hint after its time and treats a later F7 as a first press", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    vi.advanceTimersByTime(STEP_WINDOW_MS);
    expect(elements["file-step"].textContent).toBe("");

    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("says there are no more files after the last file's last change", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startAtLastBlock({ files: { hasPrevious: true, hasNext: false } });

    document.fire("keydown", { key: "F7" });
    expect(elements["file-step"].textContent).toBe("No more files");
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe("No more files");
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("ends the offer when a toolbar button moves the view", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    elements.prev.fire("click");
    expect(elements["file-step"].textContent).toBe("");
    elements.next.fire("click");
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("offers and opens the previous file with Shift+F7 at the first change", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startClient(BLOCKS, { files: BOTH_FILES });

    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(elements["file-step"].textContent).toBe(PREVIOUS_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
    document.fire("keydown", { key: "F7", shiftKey: true });

    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "previous", page: PAGE }]);
  });

  it("says there are no previous files before the first file's first change", () => {
    const { document, elements } = startClient(BLOCKS, { files: { hasPrevious: false, hasNext: true } });

    document.fire("keydown", { key: "F7", shiftKey: true });

    expect(elements["file-step"].textContent).toBe("No previous files");
  });

  it("does not confirm a step with the other key", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startClient([], { files: BOTH_FILES });

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7", shiftKey: true });

    expect(elements["file-step"].textContent).toBe(PREVIOUS_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("keeps stepping between changes in the middle of a file and clears the hint once it moves", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startClient(BLOCKS, { files: BOTH_FILES });

    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7" });

    expect(elements["scroll-result"].scrollTop).toBe(4 * 20 - 25);
    expect(elements["file-step"].textContent).toBe("");
    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(elements["file-step"].textContent).toBe("");
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("keeps today's behaviour when the diff has no file list", () => {
    vi.useFakeTimers();
    const { document, elements, messages } = startAtLastBlock({});

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe("");
    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("says there are no more files once a step finds none to open, and offers none after", () => {
    vi.useFakeTimers();
    const { document, window, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "next" } });
    expect(elements["file-step"].textContent).toBe("No more files");
    vi.advanceTimersByTime(STEP_WINDOW_MS);
    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe("No more files");
    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "next", page: PAGE }]);
  });

  it("says there are no previous files once a Shift+F7 step finds none to open, still offering the next file", () => {
    vi.useFakeTimers();
    const { document, window, elements } = startClient([], { files: BOTH_FILES });

    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7", shiftKey: true });
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "previous" } });
    expect(elements["file-step"].textContent).toBe("No previous files");
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
  });

  it("ignores a step's answer sent for another page or in the wrong shape", () => {
    vi.useFakeTimers();
    const { document, window, elements } = startAtLastBlock();

    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE + 1, direction: "next" } });
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "later" } });
    window.fire("message", { data: null });
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
  });

  it("says it is opening the next file until the step's answer comes, however long the files take to read", () => {
    vi.useFakeTimers();
    const { document, window, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    vi.advanceTimersByTime(STEP_WINDOW_MS * 2);
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    expect(elements["file-step"].dataset.tooltip).toBe("Reading the next files of the Changed files list for one with differences to show");
    document.fire("keydown", { key: "F7" });
    window.fire("message", { data: { type: "fileStepEnded", page: PAGE + 1, direction: "next" } });
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "next" } });

    expect(elements["file-step"].textContent).toBe("No more files");
    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "next", page: PAGE }]);
  });

  it("says it is opening the previous file while a Shift+F7 step reads", () => {
    vi.useFakeTimers();
    const { document, elements } = startClient(BLOCKS, { files: BOTH_FILES });

    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7", shiftKey: true });

    expect(elements["file-step"].textContent).toBe(OPENING_PREVIOUS_HINT);
    expect(elements["file-step"].dataset.tooltip).toBe("Reading the previous files of the Changed files list for one with differences to show");
  });

  it("drops the opening hint when a step ends without opening a file here, and offers the file again", () => {
    vi.useFakeTimers();
    const { document, window, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    window.fire("message", { data: { type: "fileStepEnded", page: PAGE, direction: "next" } });
    expect(elements["file-step"].textContent).toBe("");
    expect(elements["file-step"].dataset.tooltip).toBeUndefined();
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "next", page: PAGE }]);
  });

  it("keeps the previous-file hint shown since when a late answer says there are no more files", () => {
    vi.useFakeTimers();
    const { document, window, elements, messages } = startClient([], { files: BOTH_FILES });

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7", shiftKey: true });
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "next" } });
    expect(elements["file-step"].textContent).toBe(PREVIOUS_HINT);
    vi.advanceTimersByTime(STEP_WINDOW_MS);
    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].textContent).toBe("No more files");
    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "next", page: PAGE }]);
  });

  it("keeps the next-file hint shown since when a late answer says there are no previous files", () => {
    vi.useFakeTimers();
    const { document, window, elements, messages } = startClient([], { files: BOTH_FILES });

    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7" });
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "previous" } });
    expect(elements["file-step"].textContent).toBe(NEXT_HINT);
    vi.advanceTimersByTime(STEP_WINDOW_MS);
    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7", shiftKey: true });

    expect(elements["file-step"].textContent).toBe("No previous files");
    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "previous", page: PAGE }]);
  });

  it("keeps the opening hint of the other direction when an earlier step ends", () => {
    vi.useFakeTimers();
    const { document, window, elements } = startClient([], { files: BOTH_FILES });

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7", shiftKey: true });
    document.fire("keydown", { key: "F7", shiftKey: true });
    window.fire("message", { data: { type: "fileStepEnded", page: PAGE, direction: "next" } });

    expect(elements["file-step"].textContent).toBe(OPENING_PREVIOUS_HINT);
  });

  it("keeps the opening hint while F7 and Shift+F7 move within the file, until the step's answer comes", () => {
    vi.useFakeTimers();
    const { document, window, elements, messages } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(elements["scroll-result"].scrollTop).toBe(4 * 20 - 25);
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    document.fire("keydown", { key: "F7" });
    expect(elements["scroll-result"].scrollTop).toBe(9 * 20 - 25);
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    document.fire("keydown", { key: "F7" });
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    window.fire("message", { data: { type: "noAdjacentFile", page: PAGE, direction: "next" } });

    expect(elements["file-step"].textContent).toBe("No more files");
    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openAdjacentFile", direction: "next", page: PAGE }]);
  });

  it("keeps the opening hint while the toolbar buttons move within the file, until the step ends", () => {
    vi.useFakeTimers();
    const { document, window, elements } = startAtLastBlock();

    document.fire("keydown", { key: "F7" });
    document.fire("keydown", { key: "F7" });
    elements.prev.fire("click");
    expect(elements["scroll-result"].scrollTop).toBe(4 * 20 - 25);
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    elements.next.fire("click");
    expect(elements["scroll-result"].scrollTop).toBe(9 * 20 - 25);
    expect(elements["file-step"].textContent).toBe(OPENING_NEXT_HINT);
    window.fire("message", { data: { type: "fileStepEnded", page: PAGE, direction: "next" } });

    expect(elements["file-step"].textContent).toBe("");
  });

  it("starts at the last change of a file reached with Shift+F7", () => {
    const { elements } = startClient(BLOCKS, { files: BOTH_FILES, startAt: "last" });

    expect(elements["scroll-result"].scrollTop).toBe(9 * 20 - 25);
  });
});

describe("diff client line number menu", () => {
  /** An element of the page matching only `selector`, as its own `closest` finds it. */
  function elementMatching(selector: string, dataset: Record<string, string>): { readonly dataset: Record<string, string>; closest(query: string): unknown } {
    const element = { dataset, closest: (query: string): unknown => (query === selector ? element : null) };
    return element;
  }

  it("gives a right-clicked right-side line number the context of the copy menu item, leaving the event to VS Code", () => {
    const { document } = startClient();
    const number = elementMatching("#scroll-result .num", { number: "12" });

    const event = document.fire("contextmenu", { target: number });

    expect(JSON.parse(number.dataset.vscodeContext)).toEqual({
      webviewSection: "resultLineNumber",
      page: PAGE,
      lineNumber: 12,
      preventDefaultContextMenuItems: true,
    });
    // VS Code's webview host reads the context from the window once the event bubbles there.
    expect(event).toEqual({ isDefaultPrevented: false, isPropagationStopped: false });
  });

  it("leaves the menu anywhere else as it is", () => {
    const { document } = startClient();
    const code = elementMatching("#scroll-result .code", {});

    document.fire("contextmenu", { target: code });

    expect(code.dataset).toEqual({});
  });
});

describe("diff client working copy", () => {
  it("asks with F4 for the working copy at the marked change, keeping the key from VS Code", () => {
    const { document, messages } = startClient();
    document.fire("keydown", { key: "F7" });

    const event = document.fire("keydown", { key: "F4" });

    expect(messages).toEqual([{ type: "ready", page: PAGE }, { type: "openWorkingCopy", line: 4, page: PAGE }]);
    expect(event).toEqual({ isDefaultPrevented: true, isPropagationStopped: true });
  });

  it("asks for the top visible line once the marked change is out of view", () => {
    const { elements, document, messages } = startClient();
    const result = elements["scroll-result"];
    result.scrollTop = 250;
    result.fire("scroll");

    document.fire("keydown", { key: "F4" });

    expect(messages.at(-1)).toEqual({ type: "openWorkingCopy", line: 12, page: PAGE });
  });

  it("asks for the top visible line when no change is marked", () => {
    const { document, messages } = startClient([]);

    document.fire("keydown", { key: "F4" });

    expect(messages.at(-1)).toEqual({ type: "openWorkingCopy", line: 0, page: PAGE });
  });

  it("leaves F4 with a modifier to VS Code", () => {
    const { document, messages } = startClient();

    const events = [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }].map((modifier) =>
      document.fire("keydown", { key: "F4", ...modifier }),
    );

    expect(messages).toEqual([{ type: "ready", page: PAGE }]);
    expect(events.every((event) => !event.isDefaultPrevented && !event.isPropagationStopped)).toBe(true);
  });

  it("leaves F4 everywhere else in VS Code alone: the extension binds no F4 key", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(MEDIA_ROOT, "..", "package.json"), "utf8")) as {
      contributes: { keybindings?: ReadonlyArray<{ key: string }> };
    };
    const keys = (manifest.contributes.keybindings ?? []).map((binding) => binding.key.toLowerCase());

    expect(keys.filter((key) => key.split(/[+ ]/).includes("f4"))).toEqual([]);
  });
});

describe("diff client tooltips", () => {
  const MARKED_SECOND = "Difference 2 of 3 is marked; F7 / Shift+F7 or ↓/↑ go to the next / previous";

  afterEach(() => vi.useRealTimers());

  it("says in the status's tooltip which difference is marked as F7 and the buttons move it", () => {
    const { elements, document } = startClient();
    expect(elements.status.dataset.tooltip).toBe("Difference 1 of 3 is marked; F7 / Shift+F7 or ↓/↑ go to the next / previous");

    document.fire("keydown", { key: "F7" });
    expect(elements.status.dataset.tooltip).toBe(MARKED_SECOND);

    elements.next.fire("click");
    elements.prev.fire("click");
    expect(elements.status.dataset.tooltip).toBe(MARKED_SECOND);
  });

  it("says no difference is marked after restoring a re-render's scroll offsets", () => {
    const before = startClient();
    before.elements["scroll-result"].scrollTop = 80;
    before.elements["scroll-result"].fire("scroll");

    const after = startClient(BLOCKS, { state: before.savedState() });

    expect(after.elements.status.dataset.tooltip).toBe("3 differences, none marked since the view was redrawn; F7 or ↓ goes to the next");
  });

  it("says why the navigation buttons are disabled when there are no differences", () => {
    const { elements } = startClient([]);

    expect(elements.prev.dataset.tooltip).toBe("No differences to go to");
    expect(elements.next.dataset.tooltip).toBe("No differences to go to");
  });

  it("leaves the navigation buttons' own tooltips while there are differences", () => {
    const { elements } = startClient();

    expect(elements.prev.dataset.tooltip).toBeUndefined();
    expect(elements.next.dataset.tooltip).toBeUndefined();
  });

  it("explains the file-step hint while it shows and drops the tooltip with it", () => {
    vi.useFakeTimers();
    const { elements, document } = startClient(BLOCKS, { files: { hasPrevious: true, hasNext: true } });
    const hint = elements["file-step"];

    document.fire("keydown", { key: "F7", shiftKey: true });
    expect(hint.dataset.tooltip).toBe("Press Shift+F7 again within 2.5 seconds to open the previous file of the Changed files list at its last difference");

    vi.advanceTimersByTime(2_500);
    expect(hint.dataset.tooltip).toBeUndefined();
  });

  it("explains the hints at either end of the file list", () => {
    vi.useFakeTimers();
    const { elements, document } = startClient(BLOCKS, { files: { hasPrevious: false, hasNext: true }, startAt: "last" });
    const hint = elements["file-step"];

    document.fire("keydown", { key: "F7" });
    expect(hint.dataset.tooltip).toBe("Press F7 again within 2.5 seconds to open the next file of the Changed files list at its first difference");

    for (let step = 0; step < 3; step++) {
      document.fire("keydown", { key: "F7", shiftKey: true });
    }
    expect(hint.textContent).toBe("No previous files");
    expect(hint.dataset.tooltip).toBe("No earlier file of the Changed files list has differences to show");
  });

  it("explains the hint after the last file's last change", () => {
    const { elements, document } = startClient(BLOCKS, { files: { hasPrevious: true, hasNext: false }, startAt: "last" });

    document.fire("keydown", { key: "F7" });

    expect(elements["file-step"].dataset.tooltip).toBe("No later file of the Changed files list has differences to show");
  });
});

describe("diff client line wrapping", () => {
  /**
   * Base line 0 wraps onto three rows and pairs with result line 0; result line 3 wraps onto two and pairs with base
   * line 5; result line 5 wraps onto two inside the added block, which has no counterpart rows.
   */
  const WRAPPED: ClientStart = { wrappedHeights: { base: { 0: 60 }, result: { 3: 40, 5: 40 } } };

  function setWrapping(harness: Harness, isWrapping: boolean): void {
    harness.elements["wrap-lines"].checked = isWrapping;
    harness.elements["wrap-lines"].fire("change");
  }

  /** The rows' inline minimum heights, by line, for the rows that have one. */
  function minHeights(rows: readonly FakeRow[]): Record<number, string> {
    const entries = rows.map((row, line) => [line, row.style.minHeight] as const);
    return Object.fromEntries(entries.filter(([, minHeight]) => Boolean(minHeight)));
  }

  /** The current-change marker of `side` as `[top, height]` in pixels. */
  function markedPixels(elements: Record<string, FakeElement>, side: Side): [number, number] {
    const marker = elements[`current-${side}`];
    const pixels = (value: string | undefined) => Number(/^(-?[\d.]+)px$/.exec(value ?? "")?.[1]);
    return [pixels(marker.style.top), pixels(marker.style.height)];
  }

  it("starts unwrapped with the checkbox clear", () => {
    const { elements } = startClient(BLOCKS, WRAPPED);

    expect(elements["wrap-lines"].checked).toBe(false);
    expect(elements.diff.classList.contains("is-wrapping")).toBe(false);
    expect(markedRows(elements, "base")).toEqual([2, 4]);
  });

  it("wraps both panes and levels each pair of corresponding rows at the taller one", () => {
    const harness = startClient(BLOCKS, WRAPPED);

    setWrapping(harness, true);

    expect(harness.elements.diff.classList.contains("is-wrapping")).toBe(true);
    expect(minHeights(harness.rows.base)).toEqual({ 5: "40px" });
    expect(minHeights(harness.rows.result)).toEqual({ 0: "60px" });
  });

  it("measures every row once per layout and none when wrapping is turned off", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    const allRows = [...harness.rows.base, ...harness.rows.result];
    const measurements = () => allRows.reduce((sum, row) => sum + row.measurements, 0);

    setWrapping(harness, true);
    expect(measurements()).toBe(BASE_LINES + RESULT_LINES);

    setWrapping(harness, false);
    expect(measurements()).toBe(BASE_LINES + RESULT_LINES);
  });

  it("places the marker, navigation and the working-copy line by the wrapped rows", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    const { elements, document, messages } = harness;
    setWrapping(harness, true);

    // Base line 2 sits below line 0 (60px) and line 1 (20px); the deleted lines 2-3 are 40px.
    expect(markedPixels(elements, "base")).toEqual([80, 40]);
    expect(markedPixels(elements, "result")).toEqual([80, 0]);

    document.fire("keydown", { key: "F7" });
    // Result line 4: 60 + 20 + 20 + 40; the added lines 4-6 are 20 + 40 + 20.
    expect(elements["scroll-result"].scrollTop).toBe(140 - 25);
    expect(markedPixels(elements, "result")).toEqual([140, 80]);
    expect(markedPixels(elements, "base")).toEqual([180, 0]);

    elements["scroll-result"].scrollTop = 250;
    elements["scroll-result"].fire("scroll");
    document.fire("keydown", { key: "F4" });
    // 250px is half-way down result line 8 (240-260px).
    expect(messages.at(-1)).toEqual({ type: "openWorkingCopy", line: 8, page: PAGE });
  });

  it("joins the blocks' wrapped rows with the ribbons", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    setWrapping(harness, true);
    harness.flushFrames();

    const geometry = loadGeometry();
    const baseTop = harness.elements["scroll-base"].scrollTop;
    const resultTop = harness.elements["scroll-result"].scrollTop;
    const first = harness.elements.connectors.children[0] as FakeElement;
    expect(first.attributes.d).toBe(geometry.connectorPath(40, 80 - baseTop, 120 - baseTop, 80 - resultTop, 80 - resultTop));
  });

  it("keeps the top line in view when wrapping is turned on and syncs the other pane to it", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    const { elements } = harness;
    elements["scroll-result"].scrollTop = 100;
    elements["scroll-result"].fire("scroll");

    setWrapping(harness, true);

    // Result line 5 moves from 100px to 160px; the viewport's centre, 210px, is inside the added block, whose base
    // edge is at base line 6 (180px), so the base pane centres there.
    expect(elements["scroll-result"].scrollTop).toBe(160);
    expect(elements["scroll-base"].scrollTop).toBe(180 - 50);
  });

  /** Narrows both panes, reflows base line 0 onto one row and fires `count` resize events within one frame. */
  function narrowPanes(harness: Harness, count: number): void {
    for (const side of ["base", "result"] as const) {
      harness.elements[`scroll-${side}`].clientWidth -= 10;
    }
    harness.rows.base[0].wrappedHeight = 20;
    for (let index = 0; index < count; index++) {
      harness.window.fire("resize");
    }
    harness.flushFrames();
  }

  it("re-measures the rows once a frame when the panes' width changes while wrapping", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    setWrapping(harness, true);
    const allRows = [...harness.rows.base, ...harness.rows.result];
    const measurements = () => allRows.reduce((sum, row) => sum + row.measurements, 0);

    narrowPanes(harness, 3);

    expect(measurements()).toBe(2 * (BASE_LINES + RESULT_LINES));
    expect(minHeights(harness.rows.result)).toEqual({});
    expect(minHeights(harness.rows.base)).toEqual({ 5: "40px" });
  });

  it("keeps the wrapped rows when a resize leaves the panes' width alone", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    setWrapping(harness, true);
    const allRows = [...harness.rows.base, ...harness.rows.result];
    const measurements = () => allRows.reduce((sum, row) => sum + row.measurements, 0);

    harness.elements["scroll-result"].clientHeight = 80;
    harness.window.fire("resize");
    harness.flushFrames();

    expect(measurements()).toBe(BASE_LINES + RESULT_LINES);
    expect(minHeights(harness.rows.result)).toEqual({ 0: "60px" });
  });

  it("restores the unwrapped layout when wrapping is turned off", () => {
    const harness = startClient(BLOCKS, WRAPPED);
    setWrapping(harness, true);

    setWrapping(harness, false);

    expect(harness.elements.diff.classList.contains("is-wrapping")).toBe(false);
    expect(minHeights(harness.rows.base)).toEqual({});
    expect(minHeights(harness.rows.result)).toEqual({});
    expect(markedRows(harness.elements, "base")).toEqual([2, 4]);
  });

  it("keeps wrapping for the next file shown in the same tab and for a reload of the same file", () => {
    const before = startClient(BLOCKS, WRAPPED);
    setWrapping(before, true);
    before.elements["scroll-result"].fire("scroll");

    const nextFile = startClient(BLOCKS, { ...WRAPPED, title: "util.ts (a ↔ b)", state: before.savedState() });
    const reload = startClient(BLOCKS, { ...WRAPPED, state: before.savedState() });

    for (const after of [nextFile, reload]) {
      expect(after.elements["wrap-lines"].checked).toBe(true);
      expect(after.elements.diff.classList.contains("is-wrapping")).toBe(true);
      expect(minHeights(after.rows.result)).toEqual({ 0: "60px" });
    }
    expect(nextFile.elements["scroll-result"].scrollTop).toBe(80 - 25);
  });

  it("saves the choice as soon as it is made", () => {
    const harness = startClient(BLOCKS, WRAPPED);

    setWrapping(harness, true);
    const after = startClient(BLOCKS, { ...WRAPPED, title: "util.ts (a ↔ b)", state: harness.savedState() });

    expect(after.elements["wrap-lines"].checked).toBe(true);
  });
});

describe("diff client overview ruler", () => {
  // The ruler is 100px tall and the right pane's content 400px, so the ruler shows it at a quarter of its size.

  /** The marks on the ruler as `[className, top, height]`. */
  function overviewMarks(elements: Record<string, FakeElement>): [string, string, string][] {
    return markLayer(elements).children.map((child) => {
      const mark = child as FakeElement;
      return [mark.className, mark.style.top, mark.style.height];
    });
  }

  function markLayer(elements: Record<string, FakeElement>): FakeElement {
    return elements.overview.children[0] as FakeElement;
  }

  function viewportBox(elements: Record<string, FakeElement>): [string, string] {
    const box = elements.overview.children[1] as FakeElement;
    return [box.style.top, box.style.height];
  }

  it("marks every change where it sits in the right pane, outlining the current one, and boxes the visible part", () => {
    const { elements } = startClient();

    // The deleted block's empty range at 40px gets the least height, centred on it; the others scale.
    expect(overviewMarks(elements)).toEqual([
      ["overview-mark overview-deleted is-current", "8.5px", "3px"],
      ["overview-mark overview-added", "20px", "15px"],
      ["overview-mark overview-modified", "45px", "15px"],
    ]);
    // The pane shows 15-115px of the content.
    expect(viewportBox(elements)).toEqual(["3.75px", "25px"]);
    expect(markLayer(elements).redraws).toBe(1);
  });

  it("moves only the box as the view scrolls", () => {
    const { elements } = startClient();
    const result = elements["scroll-result"];

    result.scrollTop = 200;
    result.fire("scroll");

    expect(viewportBox(elements)).toEqual(["50px", "25px"]);
    expect(markLayer(elements).redraws).toBe(1);
  });

  it("moves the outline with F7, redrawing the marks once", () => {
    const { elements, document } = startClient();

    document.fire("keydown", { key: "F7" });

    expect(overviewMarks(elements).map(([className]) => className)).toEqual([
      "overview-mark overview-deleted",
      "overview-mark overview-added is-current",
      "overview-mark overview-modified",
    ]);
    expect(markLayer(elements).redraws).toBe(2);
  });

  it("centres the point clicked off the box, keeping focus and selection where they are", () => {
    const { elements } = startClient();
    const ruler = elements.overview;

    // 75px down the ruler is 300px down the content.
    ruler.fire("pointerdown", { clientY: 75, button: 0, pointerId: 1 });
    ruler.fire("pointerup", { clientY: 75, button: 0, pointerId: 1 });

    expect(elements["scroll-result"].scrollTop).toBe(300 - 50);
    expect(ruler.fire("mousedown").isDefaultPrevented).toBe(true);
  });

  it("scrolls by the distance the box is dragged until the pointer is released", () => {
    const { elements } = startClient();
    const ruler = elements.overview;
    const result = elements["scroll-result"];

    ruler.fire("pointerdown", { clientY: 10, button: 0, pointerId: 7 });
    expect(result.scrollTop).toBe(15);
    expect(ruler.capturedPointer).toBe(7);
    expect(ruler.classList.contains("is-dragging")).toBe(true);

    ruler.fire("pointermove", { clientY: 20, pointerId: 7 });
    expect(result.scrollTop).toBe(15 + 40);

    ruler.fire("pointerup", { clientY: 20, button: 0, pointerId: 7 });
    ruler.fire("pointermove", { clientY: 40, pointerId: 7 });
    expect(result.scrollTop).toBe(55);
    expect(ruler.classList.contains("is-dragging")).toBe(false);
  });

  it("ignores buttons other than the main one", () => {
    const { elements } = startClient();

    elements.overview.fire("pointerdown", { clientY: 75, button: 2, pointerId: 1 });

    expect(elements["scroll-result"].scrollTop).toBe(15);
    expect(elements.overview.classList.contains("is-dragging")).toBe(false);
  });

  it("places the marks by the wrapped rows, redrawing them once per layout", () => {
    const harness = startClient(BLOCKS, { wrappedHeights: { base: { 0: 60 }, result: { 3: 40, 5: 40 } } });
    harness.elements["wrap-lines"].checked = true;
    harness.elements["wrap-lines"].fire("change");

    // Result line 0 is levelled at 60px and lines 3 and 5 wrap onto 40px: the blocks lie at 80px, 140-220px and
    // 260-320px.
    expect(overviewMarks(harness.elements).map(([, top, height]) => [top, height])).toEqual([
      ["18.5px", "3px"],
      ["35px", "20px"],
      ["65px", "15px"],
    ]);
    expect(markLayer(harness.elements).redraws).toBe(2);
  });

  it("redraws the marks to the ruler's new height after a resize", () => {
    const { elements, window } = startClient();

    elements.overview.clientHeight = 200;
    window.fire("resize");

    expect(overviewMarks(elements)[1].slice(1)).toEqual(["40px", "30px"]);
    expect(viewportBox(elements)).toEqual(["7.5px", "50px"]);
  });

  it("draws no marks when there are no differences", () => {
    const { elements } = startClient([]);

    expect(overviewMarks(elements)).toEqual([]);
  });
});
