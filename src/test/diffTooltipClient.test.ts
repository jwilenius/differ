import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HighlightedText } from "../model/syntaxTokens";
import { buildTwoWayDiff } from "../model/twoWayDiff";
import { HtmlTwoWayDiffRenderer } from "../render/html/twoWayDiffRenderer";
import { clientSource, FakeWebview, rect } from "./historyClientFixture";
import type { FakeElement } from "./historyClientFixture";

/** The client's hover delay, about VS Code's. */
const SHOW_DELAY_MS = 500;
/** The scripts the diff page loads, in its order. */
const DIFF_CLIENT_SOURCE = clientSource(["diffGeometry.js", "overviewRuler.js", "codeCells.js", "tooltip.js", "diff.js"]);

function unstyled(text: string): HighlightedText {
  return { styles: [{ color: null, fontStyle: 0 }], lines: text.split("\n").map((line) => [{ length: line.length, styleIndex: 0 }]) };
}

function open(baseText: string, resultText: string): FakeWebview {
  const html = new HtmlTwoWayDiffRenderer().render(
    {
      diff: buildTwoWayDiff(baseText, resultText, { wordLevel: true }),
      baseText,
      resultText,
      baseHighlight: unstyled(baseText),
      resultHighlight: unstyled(resultText),
    },
    {
      assets: { styleUri: "res://diff.css", scriptUri: "res://diff.js", cspSource: "res:" },
      geometryScriptUri: "res://diffGeometry.js",
      overviewRulerScriptUri: "res://overviewRuler.js",
      codeCellsScriptUri: "res://codeCells.js",
      tooltipScriptUri: "res://tooltip.js",
      tooltipStyleUri: "res://tooltip.css",
      nonce: "abcdefghijklmnop0123",
      cspSource: "res:",
      baseLabel: "1807da6c",
      resultLabel: "Working tree",
      basePath: "src/a.ts",
      resultPath: "src/a.ts",
      title: "a.ts (1807da6c ↔ Working tree)",
      page: 1,
    },
  );
  return new FakeWebview(DIFF_CLIENT_SOURCE).load(html);
}

function tooltip(webview: FakeWebview): FakeElement {
  return webview.element("webview-tooltip");
}

/** The text the tooltip shows, or null while it is hidden. */
function shown(webview: FakeWebview): string | null {
  const element = tooltip(webview);
  return element.hidden ? null : element.textContent;
}

function hoverUntilShown(webview: FakeWebview, target: FakeElement): void {
  webview.hover(target);
  vi.advanceTimersByTime(SHOW_DELAY_MS);
}

/** The `index`th line number (0-based) of a pane. */
function lineNumber(webview: FakeWebview, side: "base" | "result", index: number): FakeElement {
  return webview.element(`scroll-${side}`).querySelectorAll("span.num")[index]!;
}

describe("diff tooltip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a toolbar button's tooltip once the pointer has rested on it for the hover delay", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");

    webview.hover(webview.element("open-native"));
    vi.advanceTimersByTime(SHOW_DELAY_MS - 1);
    expect(shown(webview)).toBeNull();
    vi.advanceTimersByTime(1);

    expect(shown(webview)).toBe("Show this comparison in VS Code's built-in diff editor");
  });

  it("shows a disabled button's tooltip, which says why it is disabled", () => {
    const webview = open("same", "same");
    const next = webview.element("next");
    expect((next as FakeElement & { readonly disabled?: boolean }).disabled).toBe(true);

    hoverUntilShown(webview, next);

    expect(shown(webview)).toBe("No differences to go to");
  });

  it("shows a line number's tooltip, which names the difference the line is part of", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");

    hoverUntilShown(webview, lineNumber(webview, "base", 1));

    expect(shown(webview)).toBe("Line 2, in difference 1 of 1 (modified)");
  });

  it("hides a line number's tooltip as its pane scrolls", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");
    hoverUntilShown(webview, lineNumber(webview, "result", 0));

    webview.fire(webview.element("scroll-result"), "scroll");

    expect(shown(webview)).toBeNull();
  });

  it("shows no tooltip while a mouse button is held, as during a drag of the overview ruler or a selection", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");
    const dragging = { clientX: 10, clientY: 10, buttons: 1 };
    hoverUntilShown(webview, lineNumber(webview, "result", 0));

    webview.hover(webview.element("status"), dragging);
    vi.advanceTimersByTime(SHOW_DELAY_MS);

    expect(shown(webview)).toBeNull();
  });

  it("hides when the button is clicked, and stays hidden while the pointer rests on it", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");
    const next = webview.element("next");
    hoverUntilShown(webview, next);

    webview.click(next);
    webview.hover(next);
    vi.advanceTimersByTime(SHOW_DELAY_MS);

    expect(shown(webview)).toBeNull();
  });

  it("hides when the pointer leaves the page", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");
    hoverUntilShown(webview, webview.element("status"));

    webview.leave();

    expect(shown(webview)).toBeNull();
  });

  it("keeps a tooltip near the page's right edge inside the page", () => {
    const webview = open("a\nold\nb", "a\nnew\nb");
    const openNative = webview.element("open-native");
    openNative.box = rect(700, 4, 96, 22);
    tooltip(webview).box = rect(0, 0, 300, 24);

    hoverUntilShown(webview, openNative);

    expect(tooltip(webview).style).toMatchObject({ left: "496px", top: "30px" });
  });

  it("shows the status's tooltip as navigating changes it, and leaves no native title anywhere", () => {
    const webview = open("a\nold\nb\nc", "a\nnew\nb\nc\nadded");

    webview.click(webview.element("next"));
    hoverUntilShown(webview, webview.element("status"));

    expect(shown(webview)).toBe("Difference 2 of 2 is marked; F7 / Shift+F7 or ↓/↑ go to the next / previous");
    expect(webview.document.descendants().filter((element) => element.hasAttribute("title"))).toEqual([]);
  });
});
