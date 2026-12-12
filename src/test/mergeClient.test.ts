import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResultPosition } from "../model/mergeHistory";
import { acceptSide, startMerge, tallyMerge, type MergeState } from "../model/mergeSession";
import { describeMerge } from "../model/mergeView";
import type { HighlightedText } from "../model/syntaxTokens";
import { HtmlMergeViewRenderer } from "../render/html/mergeViewRenderer";
import { MergePage, rect, type FakeElement, type FakeNode, type FakeText, type PostedMessage } from "./mergeClientFixture";

const PAGE = 3;
const EDIT_DEBOUNCE_MS = 400;
/** The tooltip's hover delay, about VS Code's. */
const TOOLTIP_DELAY_MS = 500;
// A left insertion before b, a right change of c, and a right addition at the end: none conflict.
const BASE = "a\nb\nc\nd";
const LEFT = "a\nX\nb\nc\nd";
const RIGHT = "a\nb\nC\nd\nE";

function unstyled(lines: readonly string[]): HighlightedText {
  return { styles: [{ color: null, fontStyle: 0 }], lines: lines.map((line) => [{ length: line.length, styleIndex: 0 }]) };
}

function renderPage(state: MergeState, caret: ResultPosition | null): string {
  const input = {
    state,
    chunks: describeMerge(state, { wordLevel: true }),
    tally: tallyMerge(state),
    leftHighlight: unstyled(state.leftLines),
    rightHighlight: unstyled(state.rightLines),
    resultHighlight: unstyled(state.resultLines),
  };
  return new HtmlMergeViewRenderer().render(input, {
    nonce: "abcdefghijklmnop0123",
    cspSource: "https://res",
    title: "Merge: a.ts",
    styleUris: [],
    scriptUris: [],
    leftLabel: "main",
    rightLabel: "feature",
    resultPath: "a.ts",
    isSidesSwapped: false,
    page: PAGE,
    caret,
  });
}

/** A page that has loaded and waits for the host to say that it is current. */
function openLockedPage(state: MergeState = startMerge(BASE, LEFT, RIGHT), caret: ResultPosition | null = null): MergePage {
  return new MergePage(renderPage(state, caret));
}

function unlock(page: MergePage): void {
  page.receive({ type: "unlock", page: PAGE });
}

function openPage(state?: MergeState): MergePage {
  const page = openLockedPage(state);
  unlock(page);
  return page;
}

function editLine(line: number, text: string): PostedMessage {
  return { type: "editLine", line, text, page: PAGE };
}

function textOf(cell: FakeElement): FakeText {
  return cell.childNodes[0] as FakeText;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a held-back result edit", () => {
  it("is sent once typing pauses", () => {
    const page = openPage();

    page.type(page.resultCell(0), "a!");
    vi.advanceTimersByTime(EDIT_DEBOUNCE_MS - 1);
    const heldBack = [...page.posted];
    vi.advanceTimersByTime(1);

    expect(heldBack).toEqual([]);
    expect(page.posted).toEqual([editLine(0, "a!")]);
  });

  it.each<[string, (page: MergePage, cell: FakeElement) => void, string]>([
    ["Ctrl+Z", (page, cell) => page.key(cell, { key: "z", keyCode: 90, ctrlKey: true }), "undo"],
    ["Ctrl+Shift+Z", (page, cell) => page.key(cell, { key: "Z", keyCode: 90, ctrlKey: true, shiftKey: true }), "redo"],
    ["Ctrl+Y", (page, cell) => page.key(cell, { key: "y", keyCode: 89, ctrlKey: true }), "redo"],
    ["a historyUndo beforeinput", (page, cell) => page.beforeInput(cell, "historyUndo"), "undo"],
    ["a historyRedo beforeinput", (page, cell) => page.beforeInput(cell, "historyRedo"), "redo"],
    ["the browser's own undo in the result", (page, cell) => page.input(cell, "historyUndo"), "undo"],
    ["the browser's own redo in the result", (page, cell) => page.input(cell, "historyRedo"), "redo"],
    ["the menu's undo taken by the history seed", (page) => page.input(page.historySeed(), "historyUndo"), "undo"],
    ["the menu's redo taken by the history seed", (page) => page.input(page.historySeed(), "historyRedo"), "redo"],
  ])("is sent before the step that %s asks for", (_label, step, type) => {
    const page = openPage();
    const cell = page.resultCell(0);
    page.type(cell, "a!");

    step(page, cell);
    vi.runAllTimers();

    expect(page.posted).toEqual([editLine(0, "a!"), { type, page: PAGE }]);
  });

  it("is sent before the page answers the host's redrawing notice", () => {
    const page = openPage();
    page.type(page.resultCell(0), "a!");

    page.receive({ type: "redrawing", page: PAGE });
    vi.runAllTimers();

    expect(page.posted).toEqual([editLine(0, "a!"), { type: "redrawReady", caret: null, page: PAGE }]);
  });

  it("answers the host's redrawing notice with where the caret is in the result, for the new page", () => {
    const page = openPage();
    const cell = page.resultCell(1);
    cell.focus();
    page.type(cell, "b!");

    page.receive({ type: "redrawing", page: PAGE });

    expect(page.posted).toEqual([editLine(1, "b!"), { type: "redrawReady", caret: { line: 1, column: 2 }, page: PAGE }]);
  });

  it("names no caret in its answer while the focus is outside the result", () => {
    const page = openPage();
    page.type(page.resultCell(1), "b!");
    page.button((button) => button.dataset.accept === "left").focus();

    page.receive({ type: "redrawing", page: PAGE });

    expect(page.posted).toEqual([editLine(1, "b!"), { type: "redrawReady", caret: null, page: PAGE }]);
  });

  it("names no caret in its answer while the page has no focus", () => {
    const page = openPage();
    const cell = page.resultCell(1);
    cell.focus();
    page.type(cell, "b!");
    page.document.isFocused = false;

    page.receive({ type: "redrawing", page: PAGE });

    expect(page.posted).toEqual([editLine(1, "b!"), { type: "redrawReady", caret: null, page: PAGE }]);
  });

  it.each<[string, (button: FakeElement) => boolean, Record<string, unknown>]>([
    ["Apply", (button) => button.id === "apply", { type: "apply" }],
    ["Cancel", (button) => button.id === "cancel", { type: "cancel" }],
    ["Accept Left", (button) => button.dataset.accept === "left", { type: "acceptSide", side: "left" }],
    ["Accept Right", (button) => button.dataset.accept === "right", { type: "acceptSide", side: "right" }],
    ["apply non-conflicting changes", (button) => button.dataset.nonConflicting === "all", { type: "applyNonConflicting", scope: "all" }],
    ["a chunk's accept arrow", (button) => button.dataset.side === "left" && button.dataset.action === "apply", { type: "applySide", chunk: 0, side: "left" }],
    ["a chunk's ignore cross", (button) => button.dataset.side === "right" && button.dataset.action === "ignore", { type: "ignoreSide", chunk: 1, side: "right" }],
  ])("is sent before the %s action", (_label, isButton, action) => {
    const page = openPage();
    page.type(page.resultCell(0), "a!");

    page.click(page.button(isButton));
    vi.runAllTimers();

    expect(page.posted).toEqual([editLine(0, "a!"), { ...action, page: PAGE }]);
  });

  it.each<[string, (page: MergePage) => void, PostedMessage[]]>([
    [
      "a line split",
      (page) => {
        page.type(page.resultCell(0), "a!");
        page.key(page.resultCell(0), { key: "Enter" });
      },
      [editLine(0, "a!"), { type: "splitLine", line: 0, offset: 2, seq: 1, page: PAGE }],
    ],
    [
      "a join with the line above",
      (page) => {
        page.type(page.resultCell(1), "b!");
        page.placeCaret(page.resultCell(1), 0);
        page.key(page.resultCell(1), { key: "Backspace" });
      },
      [editLine(1, "b!"), { type: "joinWithPrevious", line: 1, seq: 1, page: PAGE }],
    ],
    [
      "a paste of lines",
      (page) => {
        page.type(page.resultCell(0), "a!");
        page.paste(page.resultCell(0), "x\ny");
      },
      [editLine(0, "a!"), { type: "replaceLines", line: 0, count: 1, lines: ["a!x", "y"], seq: 1, page: PAGE }],
    ],
    [
      "a removal of a selection across lines",
      (page) => {
        page.type(page.resultCell(0), "a!");
        page.select(textOf(page.resultCell(0)), 1, textOf(page.resultCell(1)), 0);
        page.key(page.resultCell(0), { key: "Delete" });
      },
      [editLine(0, "a!"), { type: "replaceLines", line: 0, count: 2, lines: ["ab"], seq: 1, page: PAGE }],
    ],
  ])("is sent before %s", (_label, edit, expected) => {
    const page = openPage();

    edit(page);
    vi.runAllTimers();

    expect(page.posted).toEqual(expected);
  });
});

describe("a page the host has not confirmed yet", () => {
  const isUnavailable = (button: FakeElement): boolean => button.disabled && button.dataset.tooltip === "Unavailable while the merge view updates";

  it("takes no typing, no action and no undo step, as it may lack edits made on it before it loaded anew", () => {
    const page = openLockedPage();
    const cell = page.resultCell(0);
    const buttons = page.document.querySelectorAll("button");
    const isUnavailableThroughout = buttons.every(isUnavailable);

    page.type(cell, "a!");
    page.key(cell, { key: "Enter" });
    buttons.forEach((button) => page.click(button));
    page.key(page.document.body, { key: "z", keyCode: 90, ctrlKey: true });
    page.key(page.document.body, { key: "y", keyCode: 89, ctrlKey: true });
    vi.runAllTimers();

    expect(isUnavailableThroughout).toBe(true);
    expect(page.posted).toEqual([]);
  });

  it("is locked by its markup already, before its scripts run", () => {
    expect(renderPage(startMerge(BASE, LEFT, RIGHT), null)).toMatch(/id="scroll-result" inert>/);
  });

  it("takes edits and actions once the host unlocks it, with its buttons as they were", () => {
    const page = openLockedPage(acceptSide(startMerge(BASE, LEFT, RIGHT), "left"));
    unlock(page);

    page.type(page.resultCell(0), "a!");
    page.click(page.button((button) => button.id === "apply"));

    expect(page.posted).toEqual([editLine(0, "a!"), { type: "apply", page: PAGE }]);
  });

  it("takes the undo and redo steps asked for while it was locked once the host unlocks it", () => {
    const page = openLockedPage();

    page.key(page.document.body, { key: "z", keyCode: 90, ctrlKey: true });
    page.key(page.document.body, { key: "y", keyCode: 89, ctrlKey: true });
    const postedWhileLocked = page.posted.length;
    unlock(page);

    expect(postedWhileLocked).toBe(0);
    expect(page.posted).toEqual([{ type: "undo", page: PAGE }, { type: "redo", page: PAGE }]);
  });

  it("gives each button its own state and tooltip back", () => {
    const page = openLockedPage(acceptSide(startMerge(BASE, LEFT, RIGHT), "left"));

    unlock(page);

    const next = page.button((button) => button.id === "next");
    const others = page.document.querySelectorAll("button").filter((button) => button.id !== "next" && button.id !== "prev");
    expect([next.disabled, next.dataset.tooltip]).toEqual([true, "No unresolved changes to go to"]);
    expect(others.some(isUnavailable)).toBe(false);
    const nothingLeftToApply = others.filter((button) => button.dataset.nonConflicting !== undefined);
    expect(others.filter((button) => button.disabled)).toEqual(nothingLeftToApply);
  });

  it("takes the caret of the step that drew it only once it can be typed in", () => {
    const page = openLockedPage(undefined, { line: 1, column: 1 });
    const focusedWhileLocked = page.document.activeElement;

    unlock(page);

    expect(focusedWhileLocked).not.toBe(page.resultCell(1));
    expect(page.document.activeElement).toBe(page.resultCell(1));
  });

  it("stays locked when the host is about to replace it", () => {
    const page = openLockedPage();

    page.receive({ type: "redrawing", page: PAGE });
    page.type(page.resultCell(0), "a!");
    vi.runAllTimers();

    expect(page.posted).toEqual([{ type: "redrawReady", caret: null, page: PAGE }]);
  });
});

describe("after Apply", () => {
  it("takes no more edits or actions", () => {
    const page = openPage();
    const cell = page.resultCell(0);
    page.type(cell, "a!");
    page.click(page.button((button) => button.id === "apply"));

    page.type(cell, "a!!");
    page.key(cell, { key: "Enter" });
    page.click(page.button((button) => button.dataset.accept === "left"));
    vi.runAllTimers();

    expect(page.posted).toEqual([editLine(0, "a!"), { type: "apply", page: PAGE }]);
    expect(page.document.getElementById("scroll-result")!.inert).toBe(true);
    expect(page.document.querySelectorAll("button").every((button) => button.disabled)).toBe(true);
  });

  it("takes no edits over a selection across lines", () => {
    const page = openPage();
    page.type(page.resultCell(0), "a!");
    page.click(page.button((button) => button.id === "apply"));
    page.select(textOf(page.resultCell(0)), 1, textOf(page.resultCell(2)), 0);

    page.key(page.document.body, { key: "Delete" });
    page.key(page.document.body, { key: "x" });
    const cut = page.cut(page.document.body);
    vi.runAllTimers();

    expect(cut).toBeNull();
    expect(page.posted).toEqual([editLine(0, "a!"), { type: "apply", page: PAGE }]);
  });
});

describe("the browser's own undo in the result", () => {
  it("is put back, latest change first, before the step goes to the host", () => {
    const page = openPage();
    const cell = page.resultCell(0);
    page.type(cell, "abc");
    const typed = textOf(cell);
    page.browserChangesText(typed, "ab");
    page.browserChangesText(typed, "");
    page.browserRemoves(typed);
    const shownAtStep: string[] = [];
    page.onPost = (message) => {
      if (message.type === "undo") {
        shownAtStep.push(cell.textContent);
      }
    };

    page.input(cell, "historyUndo");

    expect(shownAtStep).toEqual(["abc"]);
    expect(page.posted).toEqual([editLine(0, "abc"), { type: "undo", page: PAGE }]);
  });
});

describe("copying a selection across lines", () => {
  function paneLines(page: MergePage, pane: string): FakeElement[] {
    return page.document.getElementById(`scroll-${pane}`)!.querySelectorAll(".line");
  }

  function codeOf(line: FakeElement): FakeElement {
    return line.querySelector(".code")!;
  }

  function numberOf(line: FakeElement): FakeText {
    return line.querySelector(".num")!.childNodes[0] as FakeText;
  }

  it("copies a side's text without its line numbers or gutter buttons", () => {
    const page = openPage();
    const lines = paneLines(page, "left");
    page.select(textOf(codeOf(lines[1]!)), 0, textOf(codeOf(lines[3]!)), 1);

    expect(page.copy(page.document.body)).toBe("X\nb\nc");
  });

  it("copies the result's text from a drag started in the line numbers", () => {
    const page = openPage();
    const lines = paneLines(page, "result");
    page.select(numberOf(lines[1]!), 0, textOf(codeOf(lines[2]!)), 1);

    expect(page.copy(page.document.body)).toBe("b\nc");
  });

  it("leaves a selection within one line to the browser", () => {
    const page = openPage();
    const code = codeOf(paneLines(page, "left")[1]!);
    page.select(textOf(code), 0, textOf(code), 1);

    expect(page.copy(page.document.body)).toBeNull();
  });
});

describe("a selection across result lines", () => {
  /** The result line and column of a selection end, which lies in a cell's only text node. */
  function pointOf(node: FakeNode | null, offset: number): { line: number; column: number } {
    return { line: Number(node!.parentElement!.closest(".code[data-line]")!.dataset.line), column: offset };
  }

  function selectionOf(page: MergePage): { anchor: { line: number; column: number }; focus: { line: number; column: number } } {
    const { selection } = page.window;
    return { anchor: pointOf(selection.anchorNode, selection.anchorOffset), focus: pointOf(selection.focusNode, selection.focusOffset) };
  }

  function resultTexts(page: MergePage): string[] {
    return page.document.getElementById("scroll-result")!.querySelectorAll(".code[data-line]").map((cell) => cell.textContent);
  }

  function selectFromLine0To2(page: MergePage): void {
    page.select(textOf(page.resultCell(0)), 1, textOf(page.resultCell(2)), 0);
  }

  function replaceLines(line: number, count: number, lines: readonly string[]): PostedMessage {
    return { type: "replaceLines", line, count, lines, seq: 1, page: PAGE };
  }

  it.each<[string, Record<string, unknown>, string[], { line: number; column: number }]>([
    ["Backspace", { key: "Backspace" }, ["ac"], { line: 0, column: 1 }],
    ["Delete", { key: "Delete" }, ["ac"], { line: 0, column: 1 }],
    ["a typed character", { key: "x", keyCode: 88 }, ["axc"], { line: 0, column: 2 }],
    ["a character typed with AltGr", { key: "@", ctrlKey: true, altKey: true }, ["a@c"], { line: 0, column: 2 }],
    ["Enter", { key: "Enter" }, ["a", "c"], { line: 1, column: 0 }],
  ])("is replaced as one edit on %s", (_label, key, lines, caret) => {
    const page = openPage();
    selectFromLine0To2(page);

    page.key(page.resultCell(0), key);

    expect(page.posted).toEqual([replaceLines(0, 3, lines)]);
    expect(resultTexts(page)).toEqual([...lines, "d"]);
    expect(selectionOf(page).focus).toEqual(caret);
    expect(page.window.selection.isCollapsed).toBe(true);
  });

  it("dragged from the line numbers is replaced on a key the page gets outside the result", () => {
    const page = openPage();
    const number = page.resultCell(1).parentElement!.querySelector(".num")!.childNodes[0]!;
    page.select(number, 0, textOf(page.resultCell(2)), 1);

    page.key(page.document.body, { key: "Delete" });

    expect(page.posted).toEqual([replaceLines(1, 2, [""])]);
    expect(resultTexts(page)).toEqual(["a", "", "d"]);
  });

  it.each<["Enter" | " "]>([["Enter"], [" "]])("leaves %j on a focused button to the button", (key) => {
    const page = openPage();
    selectFromLine0To2(page);
    const accept = page.button((button) => button.dataset.accept === "left");

    page.pressOnButton(accept, key);

    expect(page.posted).toEqual([{ type: "acceptSide", side: "left", page: PAGE }]);
    expect(resultTexts(page)).toEqual(["a", "b", "c", "d"]);
  });

  it("leaves a key on the hidden undo seed to the browser", () => {
    const page = openPage();
    selectFromLine0To2(page);

    page.key(page.historySeed(), { key: "x", keyCode: 88 });

    expect(page.posted).toEqual([]);
    expect(resultTexts(page)).toEqual(["a", "b", "c", "d"]);
  });

  it("is replaced by text the browser inserts", () => {
    const page = openPage();
    selectFromLine0To2(page);

    page.beforeInput(page.resultCell(0), "insertText", "xy");

    expect(page.posted).toEqual([replaceLines(0, 3, ["axyc"])]);
  });

  it("is cut to the clipboard as one edit", () => {
    const page = openPage();
    selectFromLine0To2(page);

    const cut = page.cut(page.document.body);

    expect(cut).toBe("\nb\n");
    expect(page.posted).toEqual([replaceLines(0, 3, ["ac"])]);
    expect(resultTexts(page)).toEqual(["ac", "d"]);
  });

  it("is removed as one edit when an IME starts composing over it, after the held-back edit", () => {
    const page = openPage();
    page.type(page.resultCell(0), "a!");
    page.select(textOf(page.resultCell(0)), 1, textOf(page.resultCell(2)), 0);

    page.startComposition(page.resultCell(0));
    const caret = selectionOf(page);
    page.type(page.resultCell(0), "aかc");
    vi.runAllTimers();

    expect(caret).toEqual({ anchor: { line: 0, column: 1 }, focus: { line: 0, column: 1 } });
    expect(page.posted).toEqual([editLine(0, "a!"), replaceLines(0, 3, ["ac"]), editLine(0, "aかc")]);
    expect(resultTexts(page)).toEqual(["aかc", "d"]);
  });

  it("is left to the browser when an IME starts composing within one line", () => {
    const page = openPage();
    page.select(textOf(page.resultCell(1)), 0, textOf(page.resultCell(1)), 1);

    page.startComposition(page.resultCell(1));

    expect(page.posted).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a shortcut", { key: "a", ctrlKey: true }],
    ["a named key", { key: "Tab" }],
    ["a modifier", { key: "Shift", shiftKey: true }],
    ["Shift+Delete, which the browser makes a cut", { key: "Delete", shiftKey: true }],
    ["an IME's first key", { key: "Process", keyCode: 229 }],
    ["a key of an IME composition", { key: "x", isComposing: true }],
  ])("is left to the browser on %s", (_label, key) => {
    const page = openPage();
    selectFromLine0To2(page);

    page.key(page.resultCell(0), key);

    expect(page.posted).toEqual([]);
    expect(resultTexts(page)).toEqual(["a", "b", "c", "d"]);
  });

  it("grows by Shift+↓ to the line below, keeping the column", () => {
    const page = openPage();
    page.placeCaret(page.resultCell(0), 1);

    page.key(page.resultCell(0), { key: "ArrowDown", shiftKey: true });
    page.key(page.resultCell(0), { key: "ArrowDown", shiftKey: true });

    expect(selectionOf(page)).toEqual({ anchor: { line: 0, column: 1 }, focus: { line: 2, column: 1 } });
    expect(page.posted).toEqual([]);
  });

  it("grows by Shift+↑ to the line above, before its anchor", () => {
    const page = openPage();
    page.placeCaret(page.resultCell(2), 0);

    page.key(page.resultCell(2), { key: "ArrowUp", shiftKey: true });
    page.key(page.resultCell(2), { key: "ArrowUp", shiftKey: true });
    page.key(page.resultCell(2), { key: "x" });

    expect(page.posted).toEqual([replaceLines(0, 3, ["xc"])]);
  });

  it.each<[string, string, number, { line: number; column: number }]>([
    ["Shift+↓ on the last line to its end", "ArrowDown", 3, { line: 3, column: 1 }],
    ["Shift+↑ on the first line to its start", "ArrowUp", 0, { line: 0, column: 0 }],
  ])("grows by %s", (_label, key, line, focus) => {
    const page = openPage();
    page.placeCaret(page.resultCell(line), line === 0 ? 1 : 0);

    page.key(page.resultCell(line), { key, shiftKey: true });

    expect(selectionOf(page).focus).toEqual(focus);
  });

  it.each(["ctrlKey", "altKey", "metaKey"])("leaves ↓ with %s to the browser", (modifier) => {
    const page = openPage();
    page.placeCaret(page.resultCell(0), 1);

    page.key(page.resultCell(0), { key: "ArrowDown", [modifier]: true });

    expect(selectionOf(page)).toEqual({ anchor: { line: 0, column: 1 }, focus: { line: 0, column: 1 } });
  });
});

describe("Enter over a selection within a result line", () => {
  it("replaces the selection with a line break as one edit, after the held-back edit", () => {
    const page = openPage();
    page.type(page.resultCell(0), "abc");
    page.select(textOf(page.resultCell(0)), 1, textOf(page.resultCell(0)), 2);

    page.key(page.resultCell(0), { key: "Enter" });
    vi.runAllTimers();

    expect(page.posted).toEqual([
      editLine(0, "abc"),
      { type: "replaceLines", line: 0, count: 1, lines: ["a", "c"], seq: 1, page: PAGE },
    ]);
    const cells = page.document.getElementById("scroll-result")!.querySelectorAll(".code[data-line]");
    expect(cells.map((cell) => cell.textContent)).toEqual(["a", "c", "b", "c", "d"]);
    const { selection } = page.window;
    expect(selection.isCollapsed).toBe(true);
    expect(selection.focusNode!.parentElement!.closest(".code[data-line]")).toBe(cells[1]);
    expect(selection.focusOffset).toBe(0);
  });
});

describe("recoloring", () => {
  /** Two characters, then the rest of the line, as separate tokens. */
  const markup = (text: string): string => `<span class="tk-result-0">${text.slice(0, 2)}</span><span class="tk-result-1">${text.slice(2)}</span>`;
  const sideLines = (page: MergePage, side: string): FakeElement[] => page.document.getElementById(`scroll-${side}`)!.querySelectorAll(".code");

  it("says once it takes messages", () => {
    expect(openPage().postedOnLoad).toEqual([{ type: "ready", page: PAGE }]);
  });

  it("colours the sides' lines in place, keeping an edit of the result that is not sent yet", () => {
    const page = openPage();
    const cell = page.resultCell(1);
    page.type(cell, "typed");
    const recolor = {
      type: "recolor",
      page: PAGE,
      panes: [
        { pane: "left", styles: ".tk-left-0{color:#569cd6}", lines: [{ line: 1, html: '<span class="tk-left-0">X</span>' }] },
        { pane: "right", styles: "", lines: [] },
      ],
    };

    page.receive(recolor);

    expect(sideLines(page, "left")[1]!.querySelector("span")!.className).toBe("tk-left-0");
    expect(page.document.getElementById("left-styles")!.textContent).toBe(".tk-left-0{color:#569cd6}");
    expect(cell.textContent).toBe("typed");
    vi.advanceTimersByTime(EDIT_DEBOUNCE_MS);
    expect(page.posted).toEqual([editLine(1, "typed")]);
  });

  it("leaves the page alone for a page it replaced", () => {
    const page = openPage();

    page.receive({ type: "recolor", page: PAGE - 1, panes: [{ pane: "left", styles: "x", lines: [{ line: 1, html: "<b>X</b>" }] }] });

    expect(sideLines(page, "left")[1]!.querySelector("b")).toBeNull();
  });

  it("colours the result in place, leaving out a line whose text is newer", () => {
    const page = openPage(startMerge("first\nsecond", "first\nsecond", "first\nsecond"));
    page.type(page.resultCell(1), "seconds");

    page.receive({
      type: "highlight",
      page: PAGE,
      seq: 0,
      styles: "",
      lines: [{ line: 0, text: "first", html: markup("first") }, { line: 1, text: "second", html: markup("second") }],
    });

    expect(page.resultCell(0).querySelectorAll("span")).toHaveLength(2);
    expect(page.resultCell(1).querySelectorAll("span")).toEqual([]);
    expect(page.resultCell(1).textContent).toBe("seconds");
  });

  it("keeps a selection across recoloured result lines, with the focus before the anchor", () => {
    const page = openPage(startMerge("first\nsecond", "first\nsecond", "first\nsecond"));
    const [first, second] = [page.resultCell(0), page.resultCell(1)];
    // Every line starts out as one token.
    const tokenTextOf = (cell: FakeElement): FakeText => textOf(cell.querySelector("span")!);
    page.window.selection.setBaseAndExtent(tokenTextOf(second), 4, tokenTextOf(first), 3);

    page.receive({
      type: "highlight",
      page: PAGE,
      seq: 0,
      styles: "",
      lines: [{ line: 0, text: "first", html: markup("first") }, { line: 1, text: "second", html: markup("second") }],
    });

    const { anchorNode, anchorOffset, focusNode, focusOffset } = page.window.selection;
    expect([second.contains(anchorNode!), anchorNode!.textContent, anchorOffset]).toEqual([true, "cond", 2]);
    expect([first.contains(focusNode!), focusNode!.textContent, focusOffset]).toEqual([true, "rst", 1]);
  });

  it("does not touch a selection outside the recoloured lines", () => {
    const page = openPage(startMerge("first\nsecond", "first\nsecond", "first\nsecond"));
    page.select(textOf(page.resultCell(1)), 1, textOf(page.resultCell(1)), 3);
    const restore = vi.spyOn(page.window.selection, "setBaseAndExtent");

    page.receive({ type: "highlight", page: PAGE, seq: 0, styles: "", lines: [{ line: 0, text: "first", html: markup("first") }] });

    expect(restore).not.toHaveBeenCalled();
  });
});

describe("merge client tooltips", () => {
  function navigationButtons(page: MergePage): FakeElement[] {
    return [page.document.getElementById("prev")!, page.document.getElementById("next")!];
  }

  it("starts with a tooltip on every button and pane header", () => {
    const page = openPage();
    const controls = [...page.document.querySelectorAll("button"), ...page.document.querySelectorAll(".pane-header")];

    expect(controls.length).toBeGreaterThan(10);
    expect(controls.filter((control) => control.dataset.tooltip === undefined)).toEqual([]);
  });

  it("says why Prev and Next are disabled when nothing is left to resolve", () => {
    const page = openPage(acceptSide(startMerge(BASE, LEFT, RIGHT), "left"));

    for (const button of navigationButtons(page)) {
      expect(button.disabled).toBe(true);
      expect(button.dataset.tooltip).toBe("No unresolved changes to go to");
    }
  });

  it("keeps the shortcut tooltips on Prev and Next while changes remain", () => {
    const page = openPage();

    expect(navigationButtons(page).map((button) => [button.disabled, button.dataset.tooltip])).toEqual([
      [false, "Previous Change (Shift+F7)"],
      [false, "Next Change (F7)"],
    ]);
  });

  it("says why every button is disabled while the page redraws", () => {
    const page = openPage();

    page.click(page.button((button) => button.dataset.accept === "left"));

    const buttons = page.document.querySelectorAll("button");
    expect(buttons.every((button) => button.disabled && button.dataset.tooltip === "Unavailable while the merge view updates")).toBe(true);
  });

  it("numbers result lines in their tooltips after a line split", () => {
    const page = openPage();

    page.placeCaret(page.resultCell(0), 1);
    page.key(page.resultCell(0), { key: "Enter" });

    const numbers = page.document.getElementById("scroll-result")!.querySelectorAll(".num");
    expect(numbers.length).toBe(5);
    expect(numbers.map((number) => number.dataset.tooltip)).toEqual(["Line 1", "Line 2", "Line 3", "Line 4", "Line 5"]);
    expect(page.document.descendants().filter((element) => element.hasAttribute("title"))).toEqual([]);
  });
});

describe("merge client tooltip", () => {
  function tooltip(page: MergePage): FakeElement {
    return page.document.getElementById("webview-tooltip")!;
  }

  /** The text the tooltip shows, or null while it is hidden. */
  function shown(page: MergePage): string | null {
    return tooltip(page).hidden ? null : tooltip(page).textContent;
  }

  function hoverUntilShown(page: MergePage, target: FakeElement): void {
    page.hover(target);
    vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
  }

  function acceptButton(page: MergePage): FakeElement {
    return page.document.getElementById("scroll-left")!.querySelector("button.act.apply")!;
  }

  it("shows a pane header's tooltip once the pointer has rested on it for the hover delay", () => {
    const page = openPage();

    page.hover(page.document.querySelector("div.pane-result")!);
    vi.advanceTimersByTime(TOOLTIP_DELAY_MS - 1);
    expect(shown(page)).toBeNull();
    vi.advanceTimersByTime(1);

    expect(shown(page)).toBe("The result, editable: a.ts\nApply writes it to this file");
    expect(tooltip(page).getAttribute("role")).toBe("tooltip");
  });

  it("shows the tooltip of a result line's number", () => {
    const page = openPage();

    hoverUntilShown(page, page.document.getElementById("scroll-result")!.querySelectorAll(".num")[2]!);

    expect(shown(page)).toBe("Line 3");
  });

  it("shows a disabled button's tooltip", () => {
    const page = openPage(acceptSide(startMerge(BASE, LEFT, RIGHT), "left"));

    hoverUntilShown(page, page.document.getElementById("next")!);

    expect(shown(page)).toBe("No unresolved changes to go to");
  });

  it("shows a change's gutter button tooltip and hides it as its pane scrolls", () => {
    const page = openPage();
    hoverUntilShown(page, acceptButton(page));
    expect(shown(page)).toBe("Accept left change 1: apply it to the result");

    page.scroll(page.document.getElementById("scroll-left")!, 18);

    expect(shown(page)).toBeNull();
  });

  it("hides when the button is clicked, and stays hidden while the pointer rests on it", () => {
    const page = openPage();
    const next = page.document.getElementById("next")!;
    hoverUntilShown(page, next);

    page.click(next);
    page.hover(next);
    vi.advanceTimersByTime(TOOLTIP_DELAY_MS);

    expect(shown(page)).toBeNull();
  });

  it("hides when the pointer leaves the page", () => {
    const page = openPage();
    hoverUntilShown(page, page.document.getElementById("apply")!);

    page.leave();

    expect(shown(page)).toBeNull();
  });

  it("keeps a tooltip near the page's right edge inside the page", () => {
    const page = openPage();
    const apply = page.document.getElementById("apply")!;
    apply.box = rect(760, 570, 36, 24);
    tooltip(page).box = rect(0, 0, 120, 24);

    hoverUntilShown(page, apply);

    expect(tooltip(page).style).toMatchObject({ left: "676px", top: "542px" });
  });
});

describe("merge overview ruler", () => {
  // Lines are 18px; the result here has 4 lines, 72px, shown on a 72px ruler at full size.
  const RULER_HEIGHT = 72;

  /** Gives the result pane and the ruler their sizes and lets the page lay out again, as a browser does. */
  function layOut(page: MergePage, resultLineCount: number): void {
    const result = page.document.getElementById("scroll-result")!;
    result.scrollHeight = resultLineCount * 18;
    result.clientHeight = 36;
    page.document.getElementById("overview")!.clientHeight = RULER_HEIGHT;
    page.resize();
  }

  function markLayer(page: MergePage): FakeElement {
    return page.document.getElementById("overview")!.childNodes[0] as FakeElement;
  }

  /** The marks on the ruler as `[className, top, height]`. */
  function overviewMarks(page: MergePage): [string, string, string][] {
    return markLayer(page).childNodes.map((node) => {
      const mark = node as FakeElement;
      return [mark.className, mark.style.top!, mark.style.height!];
    });
  }

  function viewportBox(page: MergePage): [string, string] {
    const box = page.document.getElementById("overview")!.childNodes[1] as FakeElement;
    return [box.style.top!, box.style.height!];
  }

  it("marks every unresolved change in its tint where it sits in the result, outlining the one navigated to", () => {
    const page = openPage();

    layOut(page, 4);

    // The left insertion is an empty range before result line 1, so its mark gets the least height, centred there.
    expect(overviewMarks(page)).toEqual([
      ["overview-mark overview-added is-current", "16.5px", "3px"],
      ["overview-mark overview-modified", "36px", "18px"],
      ["overview-mark overview-added", "69px", "3px"],
    ]);
  });

  it("marks a conflict in the conflict tint", () => {
    const page = openPage(startMerge("a\nb\nc", "a\nL\nc", "a\nR\nc"));

    layOut(page, 3);

    expect(overviewMarks(page).map(([className]) => className)).toEqual(["overview-mark overview-conflict is-current"]);
  });

  it("moves only the box as the view scrolls", () => {
    const page = openPage();
    layOut(page, 4);
    const marks = [...markLayer(page).childNodes];

    page.scroll(page.document.getElementById("scroll-result")!, 36);

    expect(viewportBox(page)).toEqual(["36px", "36px"]);
    expect(markLayer(page).childNodes.every((mark, index) => mark === marks[index])).toBe(true);
  });

  it("moves the outline with F7", () => {
    const page = openPage();
    layOut(page, 4);

    page.key(page.resultCell(0), { key: "F7" });

    expect(overviewMarks(page).map(([className]) => className)).toEqual([
      "overview-mark overview-added",
      "overview-mark overview-modified is-current",
      "overview-mark overview-added",
    ]);
  });

  it("keeps the outline on the change F7 last moved to when the next one cannot scroll any further up", () => {
    const page = openPage();
    layOut(page, 4);
    const result = page.document.getElementById("scroll-result")!;
    // Three of the four lines on screen: the view scrolls one line at most, which the first F7 takes.
    result.clientHeight = 54;
    page.resize();
    page.key(page.resultCell(0), { key: "F7" });
    const top = result.scrollTop;

    page.key(page.resultCell(0), { key: "F7" });

    expect(result.scrollTop).toBe(top);
    expect(overviewMarks(page).map(([className]) => className)).toEqual([
      "overview-mark overview-added",
      "overview-mark overview-modified is-current",
      "overview-mark overview-added",
    ]);
  });

  it("follows the layout the host sends after a line split, leaving resolved changes off", () => {
    const page = openPage();
    layOut(page, 4);
    const data = JSON.parse(page.document.getElementById("merge")!.dataset.merge!) as {
      resultLineCount: number;
      chunks: { isResolved: boolean; result: [number, number] }[];
    };
    page.placeCaret(page.resultCell(0), 1);
    page.key(page.resultCell(0), { key: "Enter" });
    const shifted = data.chunks.map((chunk, index) => ({
      ...chunk,
      isResolved: index === 1,
      result: chunk.result.map((line) => line + 1),
    }));
    page.document.getElementById("scroll-result")!.scrollHeight = 5 * 18;

    page.receive({ type: "layout", page: PAGE, seq: 1, data: { ...data, resultLineCount: 5, chunks: shifted } });

    // 90px of content on the 72px ruler: the insertion before line 2 at 36px, the addition at 90px.
    expect(overviewMarks(page).map(([className, top]) => [className, top])).toEqual([
      ["overview-mark overview-added is-current", "27.3px"],
      ["overview-mark overview-added", "69px"],
    ]);
  });

  it("scrolls the result to a clicked point, centred, and the sides follow", () => {
    const page = openPage();
    layOut(page, 4);
    const result = page.document.getElementById("scroll-result")!;
    const left = page.document.getElementById("scroll-left")!;
    left.scrollHeight = 5 * 18;
    left.clientHeight = 36;
    page.scroll(result, 0);

    page.pointer(page.document.getElementById("overview")!, "pointerdown", 54);
    page.scroll(result, result.scrollTop);

    // At full size, 54px on the ruler is 54px into the result: centred in the 36px view, the view starts at 36px,
    // result line 2 ("c"); the left side, one line longer above it, follows to its line 3.
    expect(result.scrollTop).toBe(36);
    expect(left.scrollTop).toBe(54);
  });

  it("says what clicking and dragging on it do", () => {
    expect(openPage().document.getElementById("overview")!.dataset.tooltip).toBe("Overview of changes: click to jump there, or drag the shaded box to scroll");
  });
});
