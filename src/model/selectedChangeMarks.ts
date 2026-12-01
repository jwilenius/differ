import { diffLines } from "../core/lineDiff";
import type { Hunk, LineDiffResult } from "../core/lineDiff";

/** Whether the working text still has a selected change as the selection left it, or has changed it since. */
export type ChangeMarkKind = "current" | "edited";

/** How editors show the selected changes: not at all, by a bar beside each changed line, or also on the lines' text. */
export type HighlightMode = "off" | "gutter" | "gutterAndText";

/**
 * What the Gutter mode shows at the left edge of one working line's text: a bar if it is marked, and a wedge on each
 * edge with removed lines.
 */
export interface GutterMarker {
  readonly line: number;
  readonly bar: ChangeMarkKind | null;
  readonly above: ChangeMarkKind | null;
  readonly below: ChangeMarkKind | null;
}

/** Working-text lines from `start` up to, but not including, `end`. */
export interface LineRange {
  readonly start: number;
  readonly end: number;
}

/** Lines removed by the selection, or since, shown at the edge of the working line next to where they were. */
export interface ChangeGap {
  readonly kind: ChangeMarkKind;
  readonly line: number;
  readonly edge: "above" | "below";
}

/** Where the changes of a selection are in the working text, by kind. */
export interface SelectedChangeMarks {
  readonly current: readonly LineRange[];
  readonly edited: readonly LineRange[];
  readonly gaps: readonly ChangeGap[];
}

/** The changes a selection made to one file, found once and marked in each new working text of the file. */
export interface SelectedChanges {
  /** The file's lines as the selection left them. */
  readonly resultLines: readonly string[];
  /** The ranges of the file as the selection found it that the selection replaced with ranges of `resultLines`. */
  readonly hunks: readonly Hunk[];
}

/** The changes a selection made to a file, from `base`, the file as the selection found it, to `result`, as it left it. */
export function findSelectedChanges(base: string, result: string): SelectedChanges {
  const resultLines = splitLines(result);
  return { resultLines, hunks: diffLines(splitLines(base), resultLines).hunks };
}

/**
 * Finds the selected `changes` in the file's `working` text. A changed line the working text still has is current, at
 * the line that has it. One the working text has changed since is edited, at the line that replaced it, or a gap where
 * none did. Lines the selection removed become a gap between the working lines around them. Line endings do not count,
 * so a working copy with CRLF endings still matches.
 */
export function markSelectedChanges({ resultLines, hunks }: SelectedChanges, working: string): SelectedChangeMarks {
  const workingLines = splitLines(working);
  const sinceSelection = diffLines(resultLines, workingLines);
  const hunkOf = hunkIndexByBaseLine(sinceSelection.hunks, resultLines.length);

  const current = new Set<number>();
  const edited = new Set<number>();
  const gaps = new Map<string, ChangeGap>();
  const addGap = (kind: ChangeMarkKind, position: number): void => {
    const gap = gapAt(kind, position, workingLines.length);
    gaps.set(`${gap.kind}:${gap.line}:${gap.edge}`, gap);
  };

  for (const change of hunks) {
    if (change.sideStart === change.sideEnd) {
      const removal = placeRemoval(sinceSelection, hunkOf, change.sideStart);
      addGap(removal.kind, removal.position);
      continue;
    }
    for (let line = change.sideStart; line < change.sideEnd; line++) {
      const since = sinceSelection.hunks[hunkOf[line]];
      if (since === undefined) {
        current.add(sinceSelection.endPosition[line]);
      } else if (since.sideStart === since.sideEnd) {
        addGap("edited", since.sideStart);
      } else {
        edited.add(since.sideStart + Math.min(line - since.baseStart, since.sideEnd - since.sideStart - 1));
      }
    }
  }

  return { current: toRanges(current), edited: toRanges(edited), gaps: [...gaps.values()] };
}

/** The mode after `mode` in the cycle off, gutter, gutter and text, then off again. */
export function nextHighlightMode(mode: HighlightMode): HighlightMode {
  switch (mode) {
    case "off":
      return "gutter";
    case "gutter":
      return "gutterAndText";
    case "gutterAndText":
      return "off";
  }
}

/**
 * The Gutter mode's markers of `marks`, one per line with any, in line order. Two removals on the same edge of a line
 * show as one, which is edited if either is.
 */
export function gutterMarkers(marks: SelectedChangeMarks): GutterMarker[] {
  const markersByLine = new Map<number, GutterMarker>();
  const addTo = (line: number, part: Partial<Omit<GutterMarker, "line">>): void => {
    const marker = markersByLine.get(line) ?? { line, bar: null, above: null, below: null };
    markersByLine.set(line, { ...marker, ...part });
  };

  for (const kind of ["current", "edited"] as const) {
    for (const range of marks[kind]) {
      for (let line = range.start; line < range.end; line++) {
        addTo(line, { bar: kind });
      }
    }
  }
  for (const gap of marks.gaps) {
    const isShownAlready = markersByLine.get(gap.line)?.[gap.edge] === "edited";
    if (!isShownAlready) {
      addTo(gap.line, { [gap.edge]: gap.kind });
    }
  }
  return [...markersByLine.values()].sort((a, b) => a.line - b.line);
}

/** Lines of `text` without a leading byte order mark, which Git keeps but an editor's text leaves out. */
function splitLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/);
}

/** For each of `lineCount` base lines, the index of the hunk that replaces it, or -1 for a line kept as is. */
function hunkIndexByBaseLine(hunks: readonly Hunk[], lineCount: number): number[] {
  const hunkOf = new Array<number>(lineCount).fill(-1);
  hunks.forEach((hunk, index) => {
    for (let line = hunk.baseStart; line < hunk.baseEnd; line++) {
      hunkOf[line] = index;
    }
  });
  return hunkOf;
}

/** Where lines a selection removed are in the working text, before the working line at `position`, and their kind. */
interface RemovalPlace {
  readonly kind: ChangeMarkKind;
  readonly position: number;
}

/**
 * Where lines the selection removed before result line `position` are in the working text, and whether that spot
 * changed since. Lines inserted there, or a replacement around it, make it edited. A replacement that only ends there
 * leaves it current, after the replacing lines, since a diff puts removed lines before added ones.
 */
function placeRemoval(sinceSelection: LineDiffResult, hunkOf: readonly number[], position: number): RemovalPlace {
  const hunkBefore = position > 0 ? sinceSelection.hunks[hunkOf[position - 1]] : undefined;
  if (hunkBefore !== undefined) {
    const isReplacedAround = hunkOf[position] === hunkOf[position - 1];
    return isReplacedAround
      ? { kind: "edited", position: sinceSelection.startPosition[position] }
      : { kind: "current", position: hunkBefore.sideEnd };
  }
  const wasInsertedAt = sinceSelection.startPosition[position] !== sinceSelection.endPosition[position];
  return { kind: wasInsertedAt ? "edited" : "current", position: sinceSelection.startPosition[position] };
}

/** The edge between working lines at `position`: above the line there, or below the last line past the end. */
function gapAt(kind: ChangeMarkKind, position: number, workingLineCount: number): ChangeGap {
  return position < workingLineCount
    ? { kind, line: position, edge: "above" }
    : { kind, line: workingLineCount - 1, edge: "below" };
}

/** Sorted runs of consecutive line numbers. */
function toRanges(lines: ReadonlySet<number>): LineRange[] {
  const ranges: LineRange[] = [];
  for (const line of [...lines].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last !== undefined && last.end === line) {
      ranges[ranges.length - 1] = { start: last.start, end: line + 1 };
    } else {
      ranges.push({ start: line, end: line + 1 });
    }
  }
  return ranges;
}
