import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A, B, BRANCHES, FakeHost, open, rect } from "./historyClientFixture";
import type { FakeElement, FakeRect, FakeWebview } from "./historyClientFixture";

/** The client's hover delay, about VS Code's. */
const SHOW_DELAY_MS = 500;
const TOOLTIP_ID = "history-tooltip";

function tooltip(webview: FakeWebview): FakeElement {
  return webview.element(TOOLTIP_ID);
}

/** The text the tooltip shows, or null while it is hidden. */
function shown(webview: FakeWebview): string | null {
  const element = tooltip(webview);
  return element.hidden ? null : element.textContent;
}

/** Rests the pointer on `target` until its tooltip shows. */
function hoverUntilShown(webview: FakeWebview, target: FakeElement): void {
  webview.hover(target);
  vi.advanceTimersByTime(SHOW_DELAY_MS);
}

describe("history tooltip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows an element's tooltip text once the pointer has rested on it for the hover delay", () => {
    const webview = open();

    webview.hover(webview.element("history-refresh"));
    vi.advanceTimersByTime(SHOW_DELAY_MS - 1);
    expect(shown(webview)).toBeNull();
    vi.advanceTimersByTime(1);

    expect(shown(webview)).toBe("Reload history");
    expect(tooltip(webview).getAttribute("role")).toBe("tooltip");
  });

  it("shows a disabled button's tooltip", () => {
    const webview = open();
    const clear = webview.element("history-clear-selection");
    expect(clear.hasAttribute("disabled")).toBe(true);

    hoverUntilShown(webview, clear);

    expect(shown(webview)).toBe("Nothing to clear: no commits are selected");
  });

  it("shows the innermost tooltip under the pointer, as native tooltips do", () => {
    const webview = open();
    const row = webview.row(A);

    hoverUntilShown(webview, row.querySelector("span.commit-dot")!);
    expect(shown(webview)).toMatch(/^Merge commit; parents: /);

    hoverUntilShown(webview, row.querySelector("span.subject")!);
    expect(shown(webview)).toBe("Merge");
  });

  it("keeps the delay running while the pointer moves within one element", () => {
    const webview = open();
    const refresh = webview.element("history-refresh");

    webview.hover(refresh);
    vi.advanceTimersByTime(SHOW_DELAY_MS - 100);
    webview.hover(refresh, { clientX: 12, clientY: 11 });
    vi.advanceTimersByTime(100);

    expect(shown(webview)).toBe("Reload history");
  });

  it("hides at once on another element and shows that element's text after the delay", () => {
    const webview = open();
    hoverUntilShown(webview, webview.element("history-refresh"));

    webview.hover(webview.element("history-choose-repository"));
    expect(shown(webview)).toBeNull();
    vi.advanceTimersByTime(SHOW_DELAY_MS);

    expect(shown(webview)).toBe("Open another repository folder");
  });

  it("hides when the pointer moves onto an element without a tooltip", () => {
    const webview = open();
    hoverUntilShown(webview, webview.element("history-refresh"));

    webview.hover(webview.document.body);

    expect(shown(webview)).toBeNull();
  });

  it.each<[string, (webview: FakeWebview, target: FakeElement) => void]>([
    ["the pointer leaves the panel", (webview) => webview.leave()],
    ["the wheel turns", (webview, target) => webview.fire(target, "wheel")],
    ["a pane scrolls", (webview) => webview.fire(webview.document.querySelector(".commit-pane")!, "scroll")],
    ["Escape is pressed", (webview, target) => webview.key(target, "Escape")],
    ["another window takes the focus", (webview) => webview.blurWindow()],
  ])("hides when %s", (_name, act) => {
    const webview = open();
    const refresh = webview.element("history-refresh");
    hoverUntilShown(webview, refresh);

    act(webview, refresh);

    expect(shown(webview)).toBeNull();
  });

  it("hides on a click and stays hidden until the pointer moves to another element", () => {
    const webview = open();
    const refresh = webview.element("history-refresh");
    hoverUntilShown(webview, refresh);

    webview.click(refresh);
    expect(shown(webview)).toBeNull();
    hoverUntilShown(webview, refresh);
    expect(shown(webview)).toBeNull();

    webview.hover(webview.element("history-choose-repository"));
    hoverUntilShown(webview, refresh);
    expect(shown(webview)).toBe("Reload history");
  });

  it("keeps a clicked control's tooltip hidden when the update it causes re-renders the control under the pointer", () => {
    const host = new FakeHost();
    const webview = host.open({ selectedOids: [A], focusedOid: A });
    hoverUntilShown(webview, webview.element("history-clear-selection"));

    webview.click(webview.element("history-clear-selection"));
    webview.receive(host.update({ revision: 8 }));
    hoverUntilShown(webview, webview.element("history-clear-selection"));
    expect(shown(webview)).toBeNull();

    webview.hover(webview.element("history-refresh"));
    hoverUntilShown(webview, webview.element("history-clear-selection"));
    expect(shown(webview)).toBe("Nothing to clear: no commits are selected");
  });

  it("hides when an update replaces its element, then shows the replacement's text once the pointer moves", () => {
    const host = new FakeHost();
    const webview = host.open();
    hoverUntilShown(webview, webview.element("history-clear-selection"));

    webview.receive(host.update({ selectedOids: [B], focusedOid: B, revision: 8 }));
    expect(shown(webview)).toBeNull();
    vi.advanceTimersByTime(SHOW_DELAY_MS);
    expect(shown(webview)).toBeNull();

    hoverUntilShown(webview, webview.element("history-clear-selection"));
    expect(shown(webview)).toBe("Deselect every commit");
  });

  it("never shows the text of an element an update removed while the delay ran", () => {
    const host = new FakeHost();
    const webview = host.open();
    webview.hover(webview.element("history-clear-selection"));
    vi.advanceTimersByTime(SHOW_DELAY_MS / 2);

    webview.receive(host.update({ selectedOids: [B], focusedOid: B, revision: 8 }));
    vi.advanceTimersByTime(SHOW_DELAY_MS);

    expect(shown(webview)).toBeNull();
  });

  it("shows new text at once when an update changes its element's tooltip", () => {
    const host = new FakeHost();
    const webview = host.open({ refs: BRANCHES });
    hoverUntilShown(webview, webview.element("history-branch-input"));
    expect(shown(webview)).toMatch(/^Branch filter: All branches\./);

    webview.receive(host.update({ refs: BRANCHES, branch: { ref: "refs/heads/main", tipOid: A }, revision: 8 }));

    expect(shown(webview)).toMatch(/^Branch filter: main\./);
  });

  it("hides when the branch list replaces the hovered branch while typing", () => {
    const webview = open({ refs: BRANCHES });
    const input = webview.element("history-branch-input");
    webview.click(input);
    const option = webview.element("history-branch-list").querySelectorAll("li")[2]!;
    hoverUntilShown(webview, option);
    expect(shown(webview)).toBe("main");

    webview.type(input, "bug");

    expect(option.isConnected).toBe(false);
    expect(shown(webview)).toBeNull();
  });

  describe("placement", () => {
    /** Lays out Refresh at `box` and the tooltip as 120 × 24 in the 800 × 600 panel, then shows Refresh's tooltip. */
    function place(box: FakeRect): { readonly left: string; readonly top: string } {
      const webview = open();
      const element = webview.element("history-refresh");
      element.box = box;
      tooltip(webview).box = rect(0, 0, 120, 24);
      hoverUntilShown(webview, element);
      const { left, top } = tooltip(webview).style;
      return { left, top };
    }

    it("places the tooltip below its element, aligned with its left edge", () => {
      expect(place(rect(100, 30, 24, 22))).toEqual({ left: "100px", top: "56px" });
    });

    it("places it above its element when the panel has no room below", () => {
      expect(place(rect(100, 560, 24, 22))).toEqual({ left: "100px", top: "532px" });
    });

    it("keeps it inside the panel's right edge", () => {
      expect(place(rect(770, 30, 24, 22))).toEqual({ left: "676px", top: "56px" });
    });

    it("keeps it inside the panel's top edge when it fits neither above nor below", () => {
      expect(place(rect(100, 10, 24, 580))).toEqual({ left: "100px", top: "4px" });
    });
  });

  describe("keyboard focus", () => {
    it("shows on keyboard focus after the delay and hides when the focus leaves", () => {
      const webview = open();
      const refresh = webview.element("history-refresh");

      webview.tab(refresh);
      vi.advanceTimersByTime(SHOW_DELAY_MS);
      expect(shown(webview)).toBe("Reload history");

      refresh.blur();
      expect(shown(webview)).toBeNull();
    });

    it("moves to the next control's text as the focus moves", () => {
      const webview = open();
      webview.tab(webview.element("history-refresh"));
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      webview.tab(webview.element("history-search"));
      expect(shown(webview)).toBeNull();
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      expect(shown(webview)).toMatch(/subject or hash/);
    });

    it("keeps a focus tooltip while the pointer moves over an element without one", () => {
      const webview = open();
      webview.tab(webview.element("history-refresh"));
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      webview.hover(webview.document.body);

      expect(shown(webview)).toBe("Reload history");
    });

    it("hides once typing starts and stays hidden while the field keeps the focus", () => {
      const webview = open();
      const search = webview.element("history-search");
      webview.tab(search);
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      webview.key(search, "a");
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      expect(shown(webview)).toBeNull();
    });

    it("shows again when the focus comes back to a field it hid in while typing", () => {
      const webview = open();
      const search = webview.element("history-search");
      const refresh = webview.element("history-refresh");
      webview.tab(search);
      webview.key(search, "a");

      webview.key(search, "Tab", { shiftKey: true });
      webview.tab(refresh);
      webview.key(refresh, "Tab");
      webview.tab(search);
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      expect(shown(webview)).toMatch(/subject or hash/);
    });

    it("follows a pane's scroll instead of hiding", () => {
      const webview = open();
      const search = webview.element("history-search");
      webview.tab(search);

      webview.fire(webview.document.querySelector(".commit-pane")!, "scroll");
      vi.advanceTimersByTime(SHOW_DELAY_MS);
      search.box = rect(40, 100, 200, 22);
      webview.fire(webview.document.querySelector(".commit-pane")!, "scroll");

      expect(shown(webview)).toBe(search.dataset.tooltip);
      expect(tooltip(webview).style.top).toBe("126px");
    });

    it("does not show when a key re-renders the focused control and the focus comes back to it", () => {
      const host = new FakeHost();
      const webview = host.open({ selectedOids: [A], focusedOid: A });
      webview.tab(webview.element("history-clear-selection"));

      const clear = webview.element("history-clear-selection");
      webview.key(clear, "Enter");
      webview.receive(host.update({ selectedOids: [A, B], focusedOid: B, revision: 8 }));
      vi.advanceTimersByTime(SHOW_DELAY_MS);
      expect(clear.isConnected).toBe(false);
      expect(webview.document.activeElement).toBe(webview.element("history-clear-selection"));
      expect(shown(webview)).toBeNull();

      webview.tab(webview.element("history-refresh"));
      webview.tab(webview.element("history-clear-selection"));
      vi.advanceTimersByTime(SHOW_DELAY_MS);
      expect(shown(webview)).toBe("Deselect every commit");
    });

    it("does not show when a click focuses a text field", () => {
      const webview = open();

      webview.click(webview.element("history-search"));
      vi.advanceTimersByTime(SHOW_DELAY_MS);

      expect(shown(webview)).toBeNull();
    });
  });

  describe("accessibility", () => {
    /** Elements whose `aria-description` is not their tooltip text, or absent where their label already says it. */
    function misdescribed(webview: FakeWebview): FakeElement[] {
      return webview.document.descendants().filter((element) => {
        const text = element.dataset.tooltip;
        const expected = text === undefined || element.getAttribute("aria-label") === text ? null : text;
        return element.getAttribute("aria-description") !== expected;
      });
    }

    it("describes every element by its tooltip text, as a title did, unless its label already says it", () => {
      const host = new FakeHost();
      const webview = host.open({ refs: BRANCHES, selectedOids: [A], focusedOid: A });
      webview.receive(host.update({ refs: BRANCHES, selectedOids: [A, B], focusedOid: B, revision: 8 }));
      webview.click(webview.element("history-branch-input"));

      const hashCell = webview.find(".hash-cell", (cell) => cell.dataset.tooltip === A);
      expect(hashCell.getAttribute("aria-description")).toBe(A);
      expect(webview.document.querySelector(".commit-dot")!.hasAttribute("aria-description")).toBe(false);
      expect(misdescribed(webview)).toEqual([]);
    });

    it("updates the description when an update changes the tooltip text", () => {
      const host = new FakeHost();
      const webview = host.open({ refs: BRANCHES });

      webview.receive(host.update({ refs: BRANCHES, branch: { ref: "refs/heads/main", tipOid: A }, revision: 8 }));

      expect(webview.element("history-branch-input").getAttribute("aria-description")).toMatch(/^Branch filter: main\./);
      expect(misdescribed(webview)).toEqual([]);
    });
  });

  it("leaves no native tooltip on any element but select options, after updates and with the branch list open", () => {
    const host = new FakeHost();
    const webview = host.open({ refs: BRANCHES, selectedOids: [A], focusedOid: A });
    webview.receive(host.update({ refs: BRANCHES, selectedOids: [A, B], focusedOid: B, revision: 8 }));
    webview.click(webview.element("history-branch-input"));

    const titled = webview.document.descendants().filter((element) => element.hasAttribute("title"));

    expect(webview.element("history-branch-list").querySelectorAll("li").length).toBeGreaterThan(0);
    expect(titled.filter((element) => element.tagName !== "OPTION")).toEqual([]);
  });
});
