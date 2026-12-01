import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { HistorySnapshotError } from "../git/gitComparisonRepository";
import type { HistoryCheckout } from "../host/vscode/historyDiffProvider";
import {
  EDIT_REMAP_DELAY_MS,
  HIGHLIGHT_SELECTED_CHANGES_KEY,
  SelectedChangeHighlighter,
} from "../host/vscode/selectedChangeHighlighter";
import type { HighlightedSelection } from "../host/vscode/selectedChangeHighlighter";
import type { ComparisonFile, FileContentResult, FileSide, HistoryRepository, ReadyResult } from "../model/historyTypes";
import type { HighlightMode } from "../model/selectedChangeMarks";
import {
  changeVisibleTextEditors,
  editText,
  FakeMemento,
  FakeTextEditor,
  resetVscodeMock,
  vscodeMock,
} from "./vscodeMock";
import type { FakeDecorationType } from "./vscodeMock";

const ROOT = "/work/project";
const SNAPSHOT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SNAPSHOT_ID = "33333333-3333-4333-8333-333333333333";
const COMMIT_OID = "d".repeat(40);

type Contents = Readonly<Record<FileSide, FileContentResult>>;

interface FakeRepository extends HistoryRepository {
  /** Reads as `snapshot/file/side`, in the order they started. */
  readonly reads: string[];
}

function text(value: string): FileContentResult {
  return { kind: "text", text: value };
}

function lines(...values: readonly string[]): string {
  return `${values.join("\n")}\n`;
}

/** A port whose `readFile` serves `read`'s answer for each file and side, and records every read. */
function fakeRepository(read: (fileId: string, side: FileSide) => Promise<FileContentResult>): FakeRepository {
  const reads: string[] = [];
  return {
    reads,
    loadHistory: () => Promise.reject(new Error("unused")),
    readWorkingChanges: () => Promise.reject(new Error("unused")),
    resolveRef: () => Promise.reject(new Error("unused")),
    compare: () => Promise.reject(new Error("unused")),
    readFile: (snapshotId, fileId, side) => {
      reads.push(`${snapshotId}/${fileId}/${side}`);
      return read(fileId, side);
    },
    hasSnapshot: () => true,
    releaseSnapshot: () => undefined,
  };
}

/** A port serving fixed contents for each file ID. */
function servingRepository(contentsByFile: Readonly<Record<string, Contents>>): FakeRepository {
  return fakeRepository((fileId, side) => Promise.resolve(contentsByFile[fileId][side]));
}

function changedFile(id: string, filePath: string, changes: Partial<ComparisonFile> = {}): ComparisonFile {
  const side = { path: filePath, blob: "b".repeat(40), mode: "100644" };
  return { id, status: "modified", base: side, result: side, contentKind: "text", ...changes };
}

function readyResult(files: readonly ComparisonFile[], snapshotId = SNAPSHOT_ID): ReadyResult {
  return {
    kind: "ready",
    snapshotId,
    base: { kind: "commit", oid: "a".repeat(40), subject: "base" },
    orderedOids: [COMMIT_OID],
    files,
    isIncomplete: false,
  };
}

function selected(comparison: HighlightedSelection["comparison"], error: HighlightedSelection["error"] = null): HighlightedSelection {
  return { selectedOids: [COMMIT_OID], comparison, error };
}

const NOTHING_SELECTED: HighlightedSelection = { selectedOids: [], comparison: null, error: null };

function editorAt(relativePath: string, content: string): FakeTextEditor {
  return new FakeTextEditor(vscode.Uri.joinPath(vscode.Uri.file(ROOT), relativePath), content);
}

/** Where a decoration type draws: on the lines' text, in the overview ruler, or at the left edge of the text. */
type MarkPart = "text" | "ruler" | "gutter";

/** What each border a decoration type draws marks: a bar beside a line, or removed lines on its top or bottom edge. */
const MARK_BY_BORDER_WIDTH: Readonly<Record<string, { readonly part: MarkPart; readonly name: string }>> = {
  "0 0 0 3px": { part: "gutter", name: "bar" },
  "5px 8px 0 0": { part: "gutter", name: "above" },
  "0 8px 5px 0": { part: "gutter", name: "below" },
  "1px 0 0 0": { part: "text", name: "above" },
  "0 0 1px 0": { part: "text", name: "below" },
};

function partOf({ options }: FakeDecorationType): MarkPart {
  if (options.overviewRulerColor !== undefined) {
    return "ruler";
  }
  return options.borderWidth === undefined ? "text" : MARK_BY_BORDER_WIDTH[options.borderWidth].part;
}

/** Which kind of mark a decoration type draws, named by kind and, for a border, what it marks. */
function markName({ options }: FakeDecorationType): string {
  const kind = JSON.stringify(options).includes("Edited") ? "edited" : "current";
  if (options.borderWidth === undefined) {
    return kind;
  }
  return `${kind} ${MARK_BY_BORDER_WIDTH[options.borderWidth].name}`;
}

/** The marks `editor` shows on the text or in the ruler, as `[first line, last line]` per mark name; empty ones left out. */
function marksIn(editor: FakeTextEditor, part: Exclude<MarkPart, "gutter"> = "text"): Record<string, [number, number][]> {
  const marks: Record<string, [number, number][]> = {};
  for (const [type, ranges] of editor.decorations) {
    if (ranges.length > 0 && partOf(type) === part) {
      marks[markName(type)] = ranges.map((range) => [range.start.line, range.end.line]);
    }
  }
  return marks;
}

/** The lines each gutter mark is on in `editor`, by mark name; empty ones left out. */
function gutterMarksIn(editor: FakeTextEditor): Record<string, number[]> {
  const marks: Record<string, number[]> = {};
  for (const [type, ranges] of editor.decorations) {
    if (ranges.length > 0 && partOf(type) === "gutter") {
      marks[markName(type)] = ranges.map((range) => range.start.line);
    }
  }
  return marks;
}

/** Lets pending reads and the mapping after them finish. */
async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const APP = changedFile("22222222-2222-4222-8222-222222222222", "src/app.ts");
const APP_CONTENTS: Contents = { base: text(lines("a", "b", "c")), result: text(lines("a", "B", "c", "d")) };

describe("SelectedChangeHighlighter", () => {
  let memento: FakeMemento;
  let logged: string[];
  let highlighter: SelectedChangeHighlighter;

  function createHighlighter(): SelectedChangeHighlighter {
    return new SelectedChangeHighlighter(memento as unknown as vscode.Memento, { appendLine: (line) => logged.push(line) });
  }

  /** A highlighter that starts in `mode`, as it was left. */
  async function enabledHighlighter(mode: HighlightMode = "gutterAndText"): Promise<SelectedChangeHighlighter> {
    await memento.update(HIGHLIGHT_SELECTED_CHANGES_KEY, mode);
    return createHighlighter();
  }

  function checkout(repository: HistoryRepository): HistoryCheckout {
    return { repository, root: ROOT };
  }

  beforeEach(() => {
    resetVscodeMock();
    memento = new FakeMemento();
    logged = [];
  });

  afterEach(() => {
    highlighter.dispose();
    vi.useRealTimers();
  });

  describe("mode", () => {
    it("starts off and highlights nothing, without reading", async () => {
      // Arrange
      highlighter = createHighlighter();
      const repository = servingRepository({ [APP.id]: APP_CONTENTS });
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(repository), selected(readyResult([APP])));
      await settle();

      // Assert
      expect(highlighter.mode).toBe("off");
      expect([...editor.decorations.values()].every((ranges) => ranges.length === 0)).toBe(true);
      expect(repository.reads).toEqual([]);
    });

    it("cycles to gutter markers and ruler marks without marking the text, and reports and remembers the change", async () => {
      // Arrange
      highlighter = createHighlighter();
      const changes = vi.fn();
      highlighter.onDidChangeMode(changes);
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([APP])));

      // Act
      await highlighter.cycleMode();
      await settle();

      // Assert
      expect(highlighter.mode).toBe("gutter");
      expect(changes).toHaveBeenCalledTimes(1);
      expect(memento.get(HIGHLIGHT_SELECTED_CHANGES_KEY)).toBe("gutter");
      expect(gutterMarksIn(editor)).toEqual({ "current bar": [1, 3] });
      expect(marksIn(editor, "ruler")).toEqual({ current: [[1, 1], [3, 3]] });
      expect(marksIn(editor)).toEqual({});
    });

    it("cycles from the gutter to also marking the text", async () => {
      // Arrange
      highlighter = await enabledHighlighter("gutter");
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([APP])));
      await settle();

      // Act
      await highlighter.cycleMode();
      await settle();

      // Assert
      expect(highlighter.mode).toBe("gutterAndText");
      expect(gutterMarksIn(editor)).toEqual({ "current bar": [1, 3] });
      expect(marksIn(editor, "ruler")).toEqual({ current: [[1, 1], [3, 3]] });
      expect(marksIn(editor)).toEqual({ current: [[1, 1], [3, 3]] });
    });

    it("cycles from the gutter and text to off, clearing every mark", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([APP])));
      await settle();

      // Act
      await highlighter.cycleMode();
      await settle();

      // Assert
      expect(highlighter.mode).toBe("off");
      expect([...editor.decorations.values()].every((ranges) => ranges.length === 0)).toBe(true);
      expect(memento.get(HIGHLIGHT_SELECTED_CHANGES_KEY)).toBe("off");
    });

    it("starts in the mode it was left in", async () => {
      // Arrange
      highlighter = await enabledHighlighter("gutter");

      // Act
      const mode = highlighter.mode;

      // Assert
      expect(mode).toBe("gutter");
    });

    it.each(["sideways", true])("starts off when the remembered mode is unknown: %s", async (stored) => {
      // Arrange
      await memento.update(HIGHLIGHT_SELECTED_CHANGES_KEY, stored);
      highlighter = createHighlighter();

      // Act
      const mode = highlighter.mode;

      // Assert
      expect(mode).toBe("off");
    });
  });

  describe("marks", () => {
    it("draws faint whole-line backgrounds and overview ruler marks in contributed theme colors", () => {
      // Arrange
      highlighter = createHighlighter();

      // Act
      const options = vscodeMock.decorationTypes.map((type) => type.options);

      // Assert
      expect(options).toContainEqual({ isWholeLine: true, backgroundColor: new vscode.ThemeColor("jwDiffer.selectedChangeBackground") });
      expect(options).toContainEqual({ isWholeLine: true, backgroundColor: new vscode.ThemeColor("jwDiffer.selectedChangeEditedBackground") });
      for (const ruler of ["jwDiffer.selectedChangeOverviewRuler", "jwDiffer.selectedChangeEditedOverviewRuler"]) {
        expect(options).toContainEqual({
          isWholeLine: true,
          overviewRulerColor: new vscode.ThemeColor(ruler),
          overviewRulerLane: vscode.OverviewRulerLane.Center,
        });
      }
    });

    it("draws gutter marks at the left edge of the text, a bar in its kind's bar color and a wedge for removed lines", () => {
      // Arrange
      highlighter = createHighlighter();

      // Act
      const options = vscodeMock.decorationTypes.map((type) => type.options);

      // Assert
      for (const [bar, variable] of [
        ["jwDiffer.selectedChangeBar", "--vscode-jwDiffer-selectedChangeBar"],
        ["jwDiffer.selectedChangeEditedBar", "--vscode-jwDiffer-selectedChangeEditedBar"],
      ]) {
        const border = { borderStyle: "solid" };
        expect(options).toContainEqual({ ...border, isWholeLine: true, borderColor: new vscode.ThemeColor(bar), borderWidth: "0 0 0 3px" });
        expect(options).toContainEqual({ ...border, borderColor: `var(${variable}) transparent transparent`, borderWidth: "5px 8px 0 0" });
        expect(options).toContainEqual({ ...border, borderColor: `transparent transparent var(${variable})`, borderWidth: "0 8px 5px 0" });
      }
    });

    it("marks lines edited since in the edited kind and removed lines on the edge of their neighbor", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const contents: Contents = { base: text(lines("a", "b", "c", "d", "e")), result: text(lines("a", "B", "c", "e")) };
      const editor = editorAt("src/app.ts", lines("a", "B edited", "c", "e"));
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: contents })), selected(readyResult([APP])));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({ "edited": [[1, 1]], "current above": [[3, 3]] });
      expect(marksIn(editor, "ruler")).toEqual({ edited: [[1, 1]], current: [[3, 3]] });
      expect(gutterMarksIn(editor)).toEqual({ "edited bar": [1], "current above": [3] });
    });

    it("marks a removal past the last line below it", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const contents: Contents = { base: text("a\nb"), result: text("a") };
      const editor = editorAt("src/app.ts", "a");
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: contents })), selected(readyResult([APP])));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({ "current below": [[0, 0]] });
      expect(gutterMarksIn(editor)).toEqual({ "current below": [0] });
    });

    it("finds a renamed file at its result path", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const renamed = changedFile(APP.id, "src/main.ts", {
        status: "renamed",
        base: { path: "src/app.ts", blob: "b".repeat(40), mode: "100644" },
      });
      const editor = editorAt("src/main.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([renamed])));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({ current: [[1, 1], [3, 3]] });
    });

    it("marks an editor that shows the file through a workspace folder opened by a symbolic link", async () => {
      // Arrange
      const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jw-differ-highlight-")));
      try {
        const root = path.join(parent, "project");
        const link = path.join(parent, "link");
        fs.mkdirSync(root);
        fs.symlinkSync(root, link, "dir");
        vscodeMock.workspaceFolders = [{ uri: vscode.Uri.file(link), name: "link", index: 0 }];
        highlighter = await enabledHighlighter();
        const editor = new FakeTextEditor(vscode.Uri.file(path.join(link, "src", "app.ts")), lines("a", "B", "c", "d"));
        changeVisibleTextEditors([editor]);

        // Act
        highlighter.showSelection({ repository: servingRepository({ [APP.id]: APP_CONTENTS }), root }, selected(readyResult([APP])));

        // Assert
        await vi.waitFor(() => expect(marksIn(editor)).toEqual({ current: [[1, 1], [3, 3]] }));
      } finally {
        fs.rmSync(parent, { recursive: true, force: true });
      }
    });

    it("leaves editors of files the selection did not change, or deleted, unmarked and unread", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const deleted = changedFile("44444444-4444-4444-8444-444444444444", "src/gone.ts", { status: "deleted", result: null });
      const repository = servingRepository({});
      const other = editorAt("src/other.ts", lines("x"));
      const gone = editorAt("src/gone.ts", lines("x"));
      changeVisibleTextEditors([other, gone]);

      // Act
      highlighter.showSelection(checkout(repository), selected(readyResult([deleted])));
      await settle();

      // Assert
      expect(marksIn(other)).toEqual({});
      expect(marksIn(gone)).toEqual({});
      expect(repository.reads).toEqual([]);
    });

    it("marks nothing in a file whose content is not text", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const binary: FileContentResult = { kind: "nonText", reason: "binary", explanation: "Binary file", sizeBytes: 4, mode: "100644" };
      const editor = editorAt("src/app.ts", "x");
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: { base: binary, result: binary } })), selected(readyResult([APP])));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
      expect(logged).toEqual([]);
    });
    it("leaves an editor of a symbolic link unmarked and unread, since it shows the target's text", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const link = { path: "src/app.ts", blob: "b".repeat(40), mode: "120000" };
      const repository = servingRepository({ [APP.id]: APP_CONTENTS });
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(repository), selected(readyResult([{ ...APP, base: link, result: link }])));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
      expect(repository.reads).toEqual([]);
    });

    it("leaves an editor of a Git LFS pointer unmarked, since it shows the stored file's text", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const pointer = (oid: string): FileContentResult =>
        text(lines("version https://git-lfs.github.com/spec/v1", `oid sha256:${oid.repeat(64)}`, "size 12"));
      const repository = servingRepository({ [APP.id]: { base: pointer("1"), result: pointer("2") } });
      const editor = editorAt("src/app.ts", lines("large", "file"));
      changeVisibleTextEditors([editor]);

      // Act
      highlighter.showSelection(checkout(repository), selected(readyResult([APP])));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
      expect(marksIn(editor, "ruler")).toEqual({});
    });
  });

  describe("selection", () => {
    it("clears the highlights once nothing is selected", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      const shown = checkout(servingRepository({ [APP.id]: APP_CONTENTS }));
      highlighter.showSelection(shown, selected(readyResult([APP])));
      await settle();

      // Act
      highlighter.showSelection(shown, NOTHING_SELECTED);
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
    });

    it("leaves the editors alone while nothing stays selected", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      const setDecorations = vi.spyOn(editor, "setDecorations");

      // Act
      highlighter.showSelection(null, NOTHING_SELECTED);
      highlighter.showSelection(checkout(servingRepository({})), NOTHING_SELECTED);
      highlighter.showSelection(checkout(servingRepository({})), selected(null));
      await settle();

      // Assert
      expect(setDecorations).not.toHaveBeenCalled();
    });

    it("keeps the highlights while the next comparison is pending, and clears them when it is blocked", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      const shown = checkout(servingRepository({ [APP.id]: APP_CONTENTS }));
      highlighter.showSelection(shown, selected(readyResult([APP])));
      await settle();

      // Act
      highlighter.showSelection(shown, selected(null));
      await settle();
      const whilePending = marksIn(editor);
      highlighter.showSelection(shown, selected({
        kind: "blocked",
        base: { kind: "commit", oid: "a".repeat(40), subject: "base" },
        orderedOids: [COMMIT_OID],
        failingOid: COMMIT_OID,
        paths: ["src/app.ts"],
        explanation: "The patch did not apply.",
      }));
      await settle();

      // Assert
      expect(whilePending).toEqual({ current: [[1, 1], [3, 3]] });
      expect(marksIn(editor)).toEqual({});
    });

    it("leaves an editor opened while the next comparison is pending alone, once the shown snapshot is released", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const other = changedFile("55555555-5555-4555-8555-555555555555", "src/other.ts");
      let isReleased = false;
      const repository = fakeRepository((_fileId, side) =>
        isReleased ? Promise.reject(new HistorySnapshotError("released", "unknownSnapshot")) : Promise.resolve(APP_CONTENTS[side]));
      const appEditor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([appEditor]);
      const shown = checkout(repository);
      highlighter.showSelection(shown, selected(readyResult([APP, other])));
      await settle();
      highlighter.showSelection(shown, selected(null));
      isReleased = true;
      const otherEditor = editorAt("src/other.ts", lines("a", "B", "c", "d"));
      const setDecorations = vi.spyOn(otherEditor, "setDecorations");

      // Act
      changeVisibleTextEditors([appEditor, otherEditor]);
      await settle();
      changeVisibleTextEditors([appEditor, otherEditor]);
      await settle();

      // Assert
      expect(setDecorations).not.toHaveBeenCalled();
      expect(marksIn(appEditor)).toEqual({ current: [[1, 1], [3, 3]] });
      expect(repository.reads.filter((read) => read.includes(other.id))).toHaveLength(4);
      expect(logged).toEqual([]);
    });

    it("clears the highlights when the next comparison fails", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      const shown = checkout(servingRepository({ [APP.id]: APP_CONTENTS }));
      highlighter.showSelection(shown, selected(readyResult([APP])));
      await settle();

      // Act
      highlighter.showSelection(shown, selected(null, { operation: "compare", message: "git failed" }));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
    });

    it("clears the highlights when another repository's comparison is pending", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([APP])));
      await settle();

      // Act
      highlighter.showSelection(checkout(servingRepository({})), selected(null));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
    });

    it("reads each file of a comparison once, however often the same comparison is shown", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const repository = servingRepository({ [APP.id]: APP_CONTENTS });
      changeVisibleTextEditors([editorAt("src/app.ts", lines("a", "B", "c", "d"))]);
      const shown = checkout(repository);

      // Act
      highlighter.showSelection(shown, selected(readyResult([APP])));
      await settle();
      highlighter.showSelection(shown, selected(readyResult([APP])));
      changeVisibleTextEditors([editorAt("src/app.ts", lines("a", "B", "c", "d"))]);
      await settle();

      // Assert
      expect(repository.reads).toEqual([`${SNAPSHOT_ID}/${APP.id}/base`, `${SNAPSHOT_ID}/${APP.id}/result`]);
    });

    it("rereads and remarks for a new comparison of the same selection", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const updated: Contents = { base: text(lines("a", "b", "c")), result: text(lines("A", "b", "c")) };
      const repository = fakeRepository((_fileId, side) => Promise.resolve(repository.reads.length > 2 ? updated[side] : APP_CONTENTS[side]));
      const editor = editorAt("src/app.ts", lines("A", "b", "c"));
      changeVisibleTextEditors([editor]);
      const shown = checkout(repository);
      highlighter.showSelection(shown, selected(readyResult([APP])));
      await settle();

      // Act
      highlighter.showSelection(shown, selected(readyResult([APP], OTHER_SNAPSHOT_ID)));
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({ current: [[0, 0]] });
    });

    it("drops a read that finishes after the selection changed", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const finishReads: (() => void)[] = [];
      const repository = fakeRepository(async (_fileId, side) => {
        await new Promise<void>((resolve) => finishReads.push(resolve));
        return APP_CONTENTS[side];
      });
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      const shown = checkout(repository);
      highlighter.showSelection(shown, selected(readyResult([APP])));
      await settle();

      // Act
      highlighter.showSelection(shown, NOTHING_SELECTED);
      finishReads.forEach((finish) => finish());
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({});
    });

    it("logs a failed read, but not one of a released snapshot", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      const other = changedFile("55555555-5555-4555-8555-555555555555", "src/other.ts");
      const repository = fakeRepository((fileId) =>
        Promise.reject(fileId === APP.id ? new Error("git exploded") : new HistorySnapshotError("released", "unknownSnapshot")));
      changeVisibleTextEditors([editorAt("src/app.ts", "x"), editorAt("src/other.ts", "y")]);

      // Act
      highlighter.showSelection(checkout(repository), selected(readyResult([APP, other])));
      await settle();

      // Assert
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("src/app.ts");
      expect(logged[0]).toContain("git exploded");
    });
  });

  describe("editors", () => {
    it("marks an editor once it becomes visible", async () => {
      // Arrange
      highlighter = await enabledHighlighter();
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([APP])));
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));

      // Act
      changeVisibleTextEditors([editor]);
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({ current: [[1, 1], [3, 3]] });
    });

    it("remaps the marks of an edited document after the edits pause, without reading again", async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      highlighter = await enabledHighlighter();
      const repository = servingRepository({ [APP.id]: APP_CONTENTS });
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      changeVisibleTextEditors([editor]);
      highlighter.showSelection(checkout(repository), selected(readyResult([APP])));
      await settle();

      // Act
      editText(editor, lines("new", "a", "B", "c", "d"));
      await vi.advanceTimersByTimeAsync(EDIT_REMAP_DELAY_MS - 1);
      editText(editor, lines("new", "a", "B changed", "c", "d"));
      await vi.advanceTimersByTimeAsync(EDIT_REMAP_DELAY_MS - 1);
      await settle();
      const beforePause = marksIn(editor);
      await vi.advanceTimersByTimeAsync(1);
      await settle();

      // Assert
      expect(beforePause).toEqual({ current: [[1, 1], [3, 3]] });
      expect(marksIn(editor)).toEqual({ current: [[4, 4]], edited: [[2, 2]] });
      expect(repository.reads).toHaveLength(2);
    });

    it.each([
      { changing: "a document no editor shows", isShown: false },
      { changing: "another visible document", isShown: true },
    ])("remaps an edited document after its edits pause, while $changing keeps changing", async ({ isShown }) => {
      // Arrange
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      highlighter = await enabledHighlighter();
      const editor = editorAt("src/app.ts", lines("a", "B", "c", "d"));
      const busy = new FakeTextEditor(vscode.Uri.parse("output:extension-output-1"), "");
      changeVisibleTextEditors(isShown ? [editor, busy] : [editor]);
      highlighter.showSelection(checkout(servingRepository({ [APP.id]: APP_CONTENTS })), selected(readyResult([APP])));
      await settle();

      // Act
      editText(editor, lines("new", "a", "B", "c", "d"));
      for (let elapsed = 0; elapsed <= EDIT_REMAP_DELAY_MS; elapsed += EDIT_REMAP_DELAY_MS / 3) {
        editText(busy, `${busy.text}log ${elapsed}\n`);
        await vi.advanceTimersByTimeAsync(EDIT_REMAP_DELAY_MS / 3);
      }
      await settle();

      // Assert
      expect(marksIn(editor)).toEqual({ current: [[2, 2], [4, 4]] });
    });

    it("disposes its decoration types, which removes their marks", () => {
      // Arrange
      highlighter = createHighlighter();

      // Act
      highlighter.dispose();

      // Assert
      expect(vscodeMock.decorationTypes.length).toBeGreaterThan(0);
      expect(vscodeMock.decorationTypes.every((type) => type.isDisposed)).toBe(true);
    });
  });
});
