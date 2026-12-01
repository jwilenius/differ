import * as path from "node:path";
import * as vscode from "vscode";
import { HistorySnapshotError } from "../../git/gitComparisonRepository";
import type { ComparisonFile, HistoryState, ReadyResult } from "../../model/historyTypes";
import { findSelectedChanges, gutterMarkers, markSelectedChanges, nextHighlightMode } from "../../model/selectedChangeMarks";
import type { ChangeMarkKind, GutterMarker, HighlightMode, LineRange, SelectedChangeMarks, SelectedChanges } from "../../model/selectedChangeMarks";
import { aliasesThroughFolder, symlinkedWorkspaceFolders } from "./conflictedFilesContext";
import type { HistoryCheckout } from "./historyDiffProvider";
import type { HistoryLog } from "./historyViewProvider";

/** `globalState` key remembering the highlight mode. */
export const HIGHLIGHT_SELECTED_CHANGES_KEY = "jwDiffer.highlightSelectedChanges";
/** Quiet period after the last edit of a document before its highlights are mapped onto its new text. */
export const EDIT_REMAP_DELAY_MS = 300;
/** Git modes of regular and executable files; an editor of a symbolic link (120000) shows its target's text instead. */
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
/** The first line of a Git LFS pointer, which stands in Git for a file an editor shows the stored text of. */
const LFS_POINTER_START = "version https://git-lfs.github.com/spec/v1\n";

/** The part of the history state the highlights follow. */
export type HighlightedSelection = Pick<HistoryState, "selectedOids" | "comparison" | "error">;

/** Highlights, in text editors, the lines the selection in the history panel changed; implemented by `SelectedChangeHighlighter`. */
export interface SelectedChangeHighlights {
  readonly mode: HighlightMode;
  readonly onDidChangeMode: vscode.Event<void>;
  /** Moves on to the next mode: off, then the gutter, then the gutter and text, then off again. */
  cycleMode(): Promise<void>;
  /** Follows the selection of `checkout`, the repository the history panel shows; null while it shows none. */
  showSelection(checkout: HistoryCheckout | null, selection: HighlightedSelection): void;
}

/** A ready comparison whose changes are highlighted, with the files read for it so far. */
interface HighlightSource {
  readonly checkout: HistoryCheckout;
  readonly comparison: ReadyResult;
  /** Files by the `toString()` of each working-tree URI an editor may show them at; deleted files have none. */
  readonly filesByUri: Promise<ReadonlyMap<string, ComparisonFile>>;
  /** The changes of each file read, by file ID. */
  readonly changes: Map<string, Promise<FileChanges>>;
  readonly reading: AbortController;
}

/** A file's changes; null for a file without text to compare, undefined while unknown because its snapshot is released. */
type FileChanges = SelectedChanges | null | undefined;

/** The decoration types that draw one kind of mark: in the overview ruler, at the left edge of the text, and on it. */
interface MarkDecorations {
  readonly ruler: vscode.TextEditorDecorationType;
  readonly bar: vscode.TextEditorDecorationType;
  readonly wedgeAbove: vscode.TextEditorDecorationType;
  readonly wedgeBelow: vscode.TextEditorDecorationType;
  readonly lines: vscode.TextEditorDecorationType;
  readonly gapAbove: vscode.TextEditorDecorationType;
  readonly gapBelow: vscode.TextEditorDecorationType;
}

interface MarkColors {
  readonly background: string;
  readonly bar: string;
  readonly ruler: string;
}

/** The bar at the left edge of a marked line's text: 3 pixels wide, like VS Code's own change bars in the gutter. */
const BAR_WIDTH = "0 0 0 3px";

const MARK_COLORS: Readonly<Record<ChangeMarkKind, MarkColors>> = {
  current: {
    background: "jwDiffer.selectedChangeBackground",
    bar: "jwDiffer.selectedChangeBar",
    ruler: "jwDiffer.selectedChangeOverviewRuler",
  },
  edited: {
    background: "jwDiffer.selectedChangeEditedBackground",
    bar: "jwDiffer.selectedChangeEditedBar",
    ruler: "jwDiffer.selectedChangeEditedOverviewRuler",
  },
};

/**
 * Marks the lines that the commits or working changes selected in the history panel changed, in every visible editor of
 * a file they changed: in one color where the working text still has them as the selection left them, in another where
 * it has changed them since. The marks show at the left edge of the text and in the overview ruler, and in the mode that
 * asks for it also on the text. Each file's two versions are read and compared once per comparison, when an editor first
 * shows it; edits only map the changes again onto the document's text, after a quiet period.
 */
export class SelectedChangeHighlighter implements SelectedChangeHighlights, vscode.Disposable {
  private currentMode: HighlightMode;
  private source: HighlightSource | null = null;
  private readonly modeChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeMode = this.modeChanged.event;
  private readonly decorations: Readonly<Record<ChangeMarkKind, MarkDecorations>> = {
    current: createMarkDecorations("current"),
    edited: createMarkDecorations("edited"),
  };
  /** The pending remap of each edited document, by URI. */
  private readonly remapTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly memento: vscode.Memento,
    private readonly log: HistoryLog,
  ) {
    this.currentMode = rememberedMode(memento.get<unknown>(HIGHLIGHT_SELECTED_CHANGES_KEY));
    this.subscriptions = [
      this.modeChanged,
      vscode.window.onDidChangeVisibleTextEditors((editors) => this.refresh(editors)),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length > 0) {
          this.scheduleRemap(event.document);
        }
      }),
    ];
  }

  get mode(): HighlightMode {
    return this.currentMode;
  }

  async cycleMode(): Promise<void> {
    this.currentMode = nextHighlightMode(this.currentMode);
    this.modeChanged.fire();
    this.refresh(vscode.window.visibleTextEditors);
    await this.memento.update(HIGHLIGHT_SELECTED_CHANGES_KEY, this.currentMode);
  }

  showSelection(checkout: HistoryCheckout | null, { selectedOids, comparison, error }: HighlightedSelection): void {
    if (checkout === null || selectedOids.length === 0) {
      this.changeSource(null);
    } else if (comparison?.kind === "ready") {
      const isShown = this.source?.checkout === checkout && this.source.comparison.snapshotId === comparison.snapshotId;
      if (!isShown) {
        this.changeSource(createSource(checkout, comparison));
      }
    } else if (comparison !== null || error?.operation === "compare" || this.source?.checkout !== checkout) {
      // A pending comparison of the same repository keeps the last highlights until it is ready, rather than flicker.
      this.changeSource(null);
    }
  }

  dispose(): void {
    this.source?.reading.abort();
    this.source = null;
    this.remapTimers.forEach((timer) => clearTimeout(timer));
    for (const kind of Object.values(this.decorations)) {
      Object.values(kind).forEach((type) => type.dispose());
    }
    this.subscriptions.forEach((subscription) => subscription.dispose());
  }

  private changeSource(source: HighlightSource | null): void {
    if (source === null && this.source === null) {
      return;
    }
    this.source?.reading.abort();
    this.source = source;
    this.refresh(vscode.window.visibleTextEditors);
  }

  /** Marks `editors` for the shown selection, or clears them while there is none or the highlights are off. */
  private refresh(editors: readonly vscode.TextEditor[]): void {
    const source = this.currentMode === "off" ? null : this.source;
    for (const editor of editors) {
      if (source === null) {
        this.apply(editor, null);
      } else {
        void this.mark(editor, source);
      }
    }
  }

  private async mark(editor: vscode.TextEditor, source: HighlightSource): Promise<void> {
    const file = (await source.filesByUri).get(editor.document.uri.toString());
    const changes = file === undefined ? null : await this.changesOf(source, file);
    // A released snapshot means a new comparison is pending, which marks the editor once it is ready.
    if (changes === undefined || source !== this.source || this.currentMode === "off") {
      return;
    }
    const working = editor.document.getText();
    this.apply(editor, changes === null ? null : markSelectedChanges(changes, working));
  }

  /** The changes of `file`, read once per source; unknown changes are not kept. */
  private async changesOf(source: HighlightSource, file: ComparisonFile): Promise<FileChanges> {
    let changes = source.changes.get(file.id);
    if (changes === undefined) {
      changes = this.read(source, file);
      source.changes.set(file.id, changes);
    }
    const fileChanges = await changes;
    if (fileChanges === undefined) {
      source.changes.delete(file.id);
    }
    return fileChanges;
  }

  /**
   * The changes of `file`. Null when either version is not text, the result is a Git LFS pointer, or a read fails, which
   * is logged unless the read was cancelled. Undefined when the snapshot is released, as while a new comparison is pending.
   */
  private async read({ checkout, comparison, reading }: HighlightSource, file: ComparisonFile): Promise<FileChanges> {
    try {
      const [base, result] = await Promise.all(
        (["base", "result"] as const).map((side) => checkout.repository.readFile(comparison.snapshotId, file.id, side, reading.signal)),
      );
      const isComparable = base.kind === "text" && result.kind === "text" && !result.text.startsWith(LFS_POINTER_START);
      return isComparable ? findSelectedChanges(base.text, result.text) : null;
    } catch (error) {
      if (error instanceof HistorySnapshotError) {
        return undefined;
      }
      if (!reading.signal.aborted) {
        const detail = error instanceof Error ? error.message : String(error);
        this.log.appendLine(`Could not read ${file.result?.path} to highlight its selected changes: ${detail}`);
      }
      return null;
    }
  }

  /** Remaps the editors of `document` once its edits pause; a document no visible editor shows, such as output, is left. */
  private scheduleRemap(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    const isShown = editorsOf(uri).length > 0;
    if (this.currentMode === "off" || this.source === null || !isShown) {
      return;
    }
    clearTimeout(this.remapTimers.get(uri));
    const timer = setTimeout(() => {
      this.remapTimers.delete(uri);
      this.refresh(editorsOf(uri));
    }, EDIT_REMAP_DELAY_MS);
    this.remapTimers.set(uri, timer);
  }

  /** Shows `marks` in `editor` as the mode asks, replacing what it showed; null clears it. */
  private apply(editor: vscode.TextEditor, marks: SelectedChangeMarks | null): void {
    const showsText = this.currentMode === "gutterAndText";
    const markers = marks === null ? [] : gutterMarkers(marks);
    for (const kind of ["current", "edited"] as const) {
      const types = this.decorations[kind];
      const lines = (marks?.[kind] ?? []).map(toRange);
      const gaps = marks?.gaps.filter((gap) => gap.kind === kind) ?? [];
      const textGaps = showsText ? gaps : [];
      const linesWith = (part: keyof Omit<GutterMarker, "line">): vscode.Range[] =>
        markers.filter((marker) => marker[part] === kind).map((marker) => lineStart(marker.line));
      editor.setDecorations(types.ruler, [...lines, ...gaps.map((gap) => lineStart(gap.line))]);
      editor.setDecorations(types.bar, linesWith("bar"));
      editor.setDecorations(types.wedgeAbove, linesWith("above"));
      editor.setDecorations(types.wedgeBelow, linesWith("below"));
      editor.setDecorations(types.lines, showsText ? lines : []);
      editor.setDecorations(types.gapAbove, textGaps.filter((gap) => gap.edge === "above").map((gap) => lineStart(gap.line)));
      editor.setDecorations(types.gapBelow, textGaps.filter((gap) => gap.edge === "below").map((gap) => lineStart(gap.line)));
    }
  }
}

function createSource(checkout: HistoryCheckout, comparison: ReadyResult): HighlightSource {
  const filesByUri = indexByUri(checkout.root, comparison.files);
  return { checkout, comparison, filesByUri, changes: new Map(), reading: new AbortController() };
}

/** The visible editors of the document whose URI's `toString()` is `uri`. */
function editorsOf(uri: string): vscode.TextEditor[] {
  return vscode.window.visibleTextEditors.filter((editor) => editor.document.uri.toString() === uri);
}

/**
 * The `files` whose result is a regular file, by the `toString()` of each URI an editor may show them at: under `root`,
 * which is canonical, and under each workspace folder opened by a path with a symbolic link in it, as VS Code keeps that
 * path.
 */
async function indexByUri(root: string, files: readonly ComparisonFile[]): Promise<ReadonlyMap<string, ComparisonFile>> {
  const linkedFolders = await symlinkedWorkspaceFolders();
  const filesByUri = new Map<string, ComparisonFile>();
  for (const file of files) {
    if (file.result !== null && REGULAR_FILE_MODES.has(file.result.mode)) {
      const filePath = path.join(root, file.result.path);
      const aliases = linkedFolders.flatMap(({ folder, canonicalFolder }) => aliasesThroughFolder(folder, canonicalFolder, [filePath]));
      [filePath, ...aliases].forEach((alias) => filesByUri.set(vscode.Uri.file(alias).toString(), file));
    }
  }
  return filesByUri;
}

/** The highlight mode stored under `HIGHLIGHT_SELECTED_CHANGES_KEY`; off when nothing valid is. */
function rememberedMode(stored: unknown): HighlightMode {
  return stored === "gutter" || stored === "gutterAndText" ? stored : "off";
}

/**
 * Overview ruler marks for changed lines and removals; a thin bar at the left edge of each changed line's text, and a
 * wedge on the edge of a line next to removed lines; and faint whole-line backgrounds for changed lines, and thin lines
 * between the lines where some were removed.
 */
function createMarkDecorations(kind: ChangeMarkKind): MarkDecorations {
  const { background, bar, ruler } = MARK_COLORS[kind];
  const gap = { isWholeLine: true, borderColor: new vscode.ThemeColor(ruler), borderStyle: "solid" };
  return {
    ruler: vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor(ruler),
      overviewRulerLane: vscode.OverviewRulerLane.Center,
    }),
    bar: vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      borderColor: new vscode.ThemeColor(bar),
      borderStyle: "solid",
      borderWidth: BAR_WIDTH,
    }),
    wedgeAbove: vscode.window.createTextEditorDecorationType(wedge("above", bar)),
    wedgeBelow: vscode.window.createTextEditorDecorationType(wedge("below", bar)),
    lines: vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor(background) }),
    gapAbove: vscode.window.createTextEditorDecorationType({ ...gap, borderWidth: "1px 0 0 0" }),
    gapBelow: vscode.window.createTextEditorDecorationType({ ...gap, borderWidth: "0 0 1px 0" }),
  };
}

/**
 * A wedge on the top or bottom edge of a line, 8 pixels wide and 5 high, drawn as the colored border of a box with no
 * width at the line's start: its other border, on the right, is transparent, and the two meet on a diagonal. A border
 * can take only one theme color for all its sides, so the color is the theme color's CSS variable instead.
 */
function wedge(edge: "above" | "below", color: string): vscode.DecorationRenderOptions {
  const variable = `var(--vscode-${color.replaceAll(".", "-")})`;
  return edge === "above"
    ? { borderColor: `${variable} transparent transparent`, borderStyle: "solid", borderWidth: "5px 8px 0 0" }
    : { borderColor: `transparent transparent ${variable}`, borderStyle: "solid", borderWidth: "0 8px 5px 0" };
}

function toRange({ start, end }: LineRange): vscode.Range {
  return new vscode.Range(start, 0, end - 1, 0);
}

function lineStart(line: number): vscode.Range {
  return new vscode.Range(line, 0, line, 0);
}
