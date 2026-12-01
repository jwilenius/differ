import { describe, expect, it } from "vitest";
import { findSelectedChanges, gutterMarkers, markSelectedChanges, nextHighlightMode } from "../model/selectedChangeMarks";
import type { GutterMarker, SelectedChangeMarks } from "../model/selectedChangeMarks";

/** Joins lines with a final newline, as files usually end. */
function text(...lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

/** Marks the changes from `base` to `result` in `working`. */
function mark({ base, result, working }: { base: string; result: string; working: string }): SelectedChangeMarks {
  return markSelectedChanges(findSelectedChanges(base, result), working);
}

const NO_MARKS: SelectedChangeMarks = { current: [], edited: [], gaps: [] };

describe("markSelectedChanges", () => {
  it("marks one selection's changes in each working text it is given", () => {
    // Arrange
    const changes = findSelectedChanges(text("a", "b"), text("a", "B"));

    // Act
    const unedited = markSelectedChanges(changes, text("a", "B"));
    const edited = markSelectedChanges(changes, text("a", "B edited"));

    // Assert
    expect(unedited).toEqual({ ...NO_MARKS, current: [{ start: 1, end: 2 }] });
    expect(edited).toEqual({ ...NO_MARKS, edited: [{ start: 1, end: 2 }] });
  });

  it("marks nothing when the selection changed nothing", () => {
    // Arrange
    const version = text("a", "b");

    // Act
    const marks = mark({ base: version, result: version, working: version });

    // Assert
    expect(marks).toEqual(NO_MARKS);
  });

  it("marks modified and added lines that the working text still has, where it has them", () => {
    // Arrange
    const base = text("a", "b", "c");
    const result = text("a", "B", "c", "d", "e");
    const working = text("new 1", "new 2", "a", "B", "c", "d", "e");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, current: [{ start: 3, end: 4 }, { start: 5, end: 7 }] });
  });

  it("marks every line of an added file, but not the empty line after its final newline", () => {
    // Arrange
    const result = text("one", "two");

    // Act
    const marks = mark({ base: "", result, working: result });

    // Assert
    expect(marks.current).toEqual([{ start: 0, end: 2 }]);
  });

  it("leaves lines changed only in the working text unmarked", () => {
    // Arrange
    const base = text("a", "b", "c", "d");
    const result = text("a", "B", "c", "d");
    const working = text("a", "B", "c", "D");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, current: [{ start: 1, end: 2 }] });
  });

  it("marks a deletion above the line that now follows it", () => {
    // Arrange
    const base = text("a", "b", "c");
    const result = text("a", "c");

    // Act
    const marks = mark({ base, result, working: text("top", "a", "c") });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, gaps: [{ kind: "current", line: 2, edge: "above" }] });
  });

  it("marks a deletion at the end below the last line", () => {
    // Arrange
    const base = "a\nb";
    const result = "a";

    // Act
    const marks = mark({ base, result, working: result });

    // Assert
    expect(marks.gaps).toEqual([{ kind: "current", line: 0, edge: "below" }]);
  });

  it("marks a selected line edited since as edited, where the working text has the edit", () => {
    // Arrange
    const base = text("a", "b", "c");
    const result = text("a", "B", "c");
    const working = text("x", "a", "B edited", "c");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, edited: [{ start: 2, end: 3 }] });
  });

  it("keeps the still-identical lines of a change apart from the edited ones", () => {
    // Arrange
    const base = text("a", "z");
    const result = text("a", "b1", "b2", "b3", "z");
    const working = text("a", "b1", "b2 edited", "b3", "z");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, current: [{ start: 1, end: 2 }, { start: 3, end: 4 }], edited: [{ start: 2, end: 3 }] });
  });

  it("maps edited lines onto the lines that replaced them, by position, when fewer replaced them", () => {
    // Arrange
    const base = text("a", "z");
    const result = text("a", "b1", "b2", "b3", "z");
    const working = text("a", "only", "z");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, edited: [{ start: 1, end: 2 }] });
  });

  it("marks selected lines deleted since as an edited gap where they were", () => {
    // Arrange
    const base = text("a", "c");
    const result = text("a", "b", "c");
    const working = text("a", "c");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, gaps: [{ kind: "edited", line: 1, edge: "above" }] });
  });

  it("marks a deletion as edited once lines were inserted where it was", () => {
    // Arrange
    const base = text("a", "b", "c");
    const result = text("a", "c");
    const working = text("a", "inserted", "c");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks.gaps).toEqual([{ kind: "edited", line: 1, edge: "above" }]);
  });

  it.each([
    { replaced: "the line before it", base: text("a", "x", "b"), working: text("A", "b"), line: 1 },
    { replaced: "the lines before it", base: text("k", "p", "q", "r", "x", "b", "c"), working: text("k", "P", "Q", "R", "b", "c"), line: 4 },
  ])("keeps a deletion current, above the line that follows it, when $replaced changed since", ({ base, working, line }) => {
    // Arrange
    const result = base.replace("x\n", "");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, gaps: [{ kind: "current", line, edge: "above" }] });
  });

  it("keeps a deletion current, above the line that replaced the one after it since", () => {
    // Arrange
    const base = text("a", "x", "b", "c");
    const result = text("a", "b", "c");
    const working = text("a", "B", "c");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, gaps: [{ kind: "current", line: 1, edge: "above" }] });
  });

  it("marks a deletion as edited once lines were inserted where it was, though a line before it changed too", () => {
    // Arrange
    const base = text("p", "a", "x", "b");
    const result = text("p", "a", "b");
    const working = text("P", "a", "inserted", "b");

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, gaps: [{ kind: "edited", line: 2, edge: "above" }] });
  });

  it("matches versions from Git that start with a byte order mark to a working text without one", () => {
    // Arrange
    const base = "﻿a\nb\n";
    const result = "﻿x\nb\n";
    const working = "x\nb\n";

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, current: [{ start: 0, end: 1 }] });
  });

  it("matches a working text with CRLF line endings", () => {
    // Arrange
    const base = text("a", "b", "c");
    const result = text("a", "B", "c");
    const working = "a\r\nB\r\nc\r\n";

    // Act
    const marks = mark({ base, result, working });

    // Assert
    expect(marks).toEqual({ ...NO_MARKS, current: [{ start: 1, end: 2 }] });
  });
});

describe("gutterMarkers", () => {
  /** A marker of `line` with only the given parts. */
  function marker(line: number, parts: Partial<Omit<GutterMarker, "line">>): GutterMarker {
    return { line, bar: null, above: null, below: null, ...parts };
  }

  it("gives no line a marker when nothing is marked", () => {
    // Act
    const markers = gutterMarkers(NO_MARKS);

    // Assert
    expect(markers).toEqual([]);
  });

  it("puts a bar of its kind beside every marked line, in line order", () => {
    // Arrange
    const marks: SelectedChangeMarks = { ...NO_MARKS, current: [{ start: 4, end: 5 }], edited: [{ start: 1, end: 3 }] };

    // Act
    const markers = gutterMarkers(marks);

    // Assert
    expect(markers).toEqual([marker(1, { bar: "edited" }), marker(2, { bar: "edited" }), marker(4, { bar: "current" })]);
  });

  it("puts a removal on the edge of the line beside it, together with that line's bar", () => {
    // Arrange
    const marks: SelectedChangeMarks = {
      ...NO_MARKS,
      current: [{ start: 2, end: 3 }],
      gaps: [{ kind: "edited", line: 2, edge: "above" }, { kind: "current", line: 5, edge: "below" }],
    };

    // Act
    const markers = gutterMarkers(marks);

    // Assert
    expect(markers).toEqual([marker(2, { bar: "current", above: "edited" }), marker(5, { below: "current" })]);
  });

  it("shows an edited removal rather than a current one on the same edge", () => {
    // Arrange
    const marks: SelectedChangeMarks = {
      ...NO_MARKS,
      gaps: [{ kind: "edited", line: 3, edge: "above" }, { kind: "current", line: 3, edge: "above" }],
    };

    // Act
    const markers = gutterMarkers(marks);

    // Assert
    expect(markers).toEqual([marker(3, { above: "edited" })]);
  });
});

describe("nextHighlightMode", () => {
  it("cycles from off to the gutter, to the gutter and text, and back to off", () => {
    // Act
    const cycle = [nextHighlightMode("off"), nextHighlightMode("gutter"), nextHighlightMode("gutterAndText")];

    // Assert
    expect(cycle).toEqual(["gutter", "gutterAndText", "off"]);
  });
});
