import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import * as vscode from "vscode";
import { correspondingLine } from "../../model/correspondingLine";
import { buildTwoWayDiff } from "../../model/twoWayDiff";
import type { RecolorUpdate } from "../../render/html/codeMarkup";
import { HtmlTwoWayDiffRenderer, recolorDiff, type FileListNeighbours, type StartChange, type TwoWayDiffInput } from "../../render/html/twoWayDiffRenderer";
import { PageUpdates } from "./pageUpdates";
import { HighlightFailures, highlightForView, type TextHighlighter, type ViewHighlights } from "./viewHighlighting";

const VIEW_TYPE = "jwDiffer.twoWayDiff";
const NONCE_BYTES = 16;
/**
 * Settings that change token colours; `SyntaxHighlighting` drops its engine on them before the panel re-highlights.
 * A `workbench.colorTheme` change is left to the active-theme event: the setting changes before the active theme's
 * kind does, so highlighting on it would briefly pick the wrong theme.
 */
const COLOR_SETTINGS: readonly string[] = ["editor.tokenColorCustomizations"];
/**
 * Serves an empty document at any path, so VS Code gives a file that cannot open, as a deleted one, the language of its
 * name.
 */
const FILE_NAME_LANGUAGE_SCHEME = "jw-differ-file-name";
/** `webviewSection` context key `diff.js` gives a right-side line number; the manifest shows the copy menu item there. */
const RESULT_LINE_NUMBER_MENU_SECTION = "resultLineNumber";
/** Shown when a line number's copy menu item was picked on a page that another comparison has since replaced. */
export const DIFF_PAGE_CHANGED_MESSAGE = "This diff view has changed; copy the path again from the file it shows now.";

/** One side of a comparison: its cached document, the text it serves, and how the header names it. */
export interface DiffSide {
  readonly uri: vscode.Uri;
  readonly text: string;
  readonly label: string;
  readonly path: string;
}

export type FileDirection = "previous" | "next";

/**
 * How a file step ended: `opened` a file, `stopped` without one (a later open replaced it, or it told the user why), or
 * found `noFile` that way to open.
 */
export type FileStepResult = "opened" | "stopped" | "noFile";

/** Opens the neighbouring files of a comparison's file list; a missing direction has no file to open. */
export type AdjacentFiles = Readonly<Partial<Record<FileDirection, () => Promise<FileStepResult>>>>;

/** Everything a panel shows and the hooks back into the document cache that owns `base.uri` and `result.uri`. */
export interface TwoWayDiffRequest {
  readonly title: string;
  readonly base: DiffSide;
  readonly result: DiffSide;
  /** The document whose VS Code language decides highlighting for both sides. */
  readonly languageUri: vscode.Uri;
  /** Shows the same comparison in VS Code's built-in diff editor. */
  openNative(): Thenable<unknown>;
  /** Called once when the tab starts showing this comparison, before the comparison it replaced is released. */
  shown?(): void;
  /** Called once when the panel closes; the cached documents may then be forgotten. */
  release(): void;
  /**
   * Set when the diff belongs to a file list: F7 past the last change, or Shift+F7 before the first, then offers the
   * neighbouring file. Without it both keys stop at either end.
   */
  readonly adjacentFiles?: AdjacentFiles;
  /** Defaults to the first change. */
  readonly startAt?: StartChange;
  /**
   * The right side's file in the working tree, which F4 opens and whose path a line number's menu copies; absent when
   * the right side deletes the file.
   */
  readonly workingCopy?: vscode.Uri;
}

export interface TwoWayDiffPanelsOptions {
  readonly mediaRoot: vscode.Uri;
  readonly highlighter: TextHighlighter;
  readonly log: (message: string) => void;
}

/** The single diff tab and the comparison it currently shows. */
interface OpenPanel {
  readonly panel: vscode.WebviewPanel;
  request: TwoWayDiffRequest;
  /** The number of the page showing `request`; messages a page of an earlier comparison sent are dropped. */
  page: number;
  /** Directions where a file step from `page` found no file to open; a redraw of the page no longer offers them. */
  noFileDirections: Set<FileDirection>;
  /** What `page` is sent after its html; replaced along with the html. */
  updates: PageUpdates;
}

/**
 * Shows IntelliJ-style side-by-side diffs in one reusable editor tab, as VS Code's preview diff does: opening another
 * file replaces the tab's content and releases the comparison it showed. Closes the tab on dispose.
 */
export class TwoWayDiffPanels implements vscode.Disposable {
  private current: OpenPanel | null = null;
  private isDisposed = false;
  /** Highlighting of the latest `open`; an `open` that finds another one here was superseded. */
  private openHighlighting: AbortController | null = null;
  /**
   * Highlighting of the comparison shown: what `open` left to finish in the background, or the latest colour refresh,
   * superseded the same way.
   */
  private shownHighlighting: AbortController | null = null;
  /** Counts colour changes, so an `open` that highlighted across one re-highlights after showing. */
  private colorGeneration = 0;
  /** Counts the comparisons shown, numbering their pages. */
  private pageCount = 0;
  /** Counts the file steps taken, so only the latest one tells the page it ended. */
  private fileStepCount = 0;
  private readonly subscriptions: readonly vscode.Disposable[];

  constructor(private readonly options: TwoWayDiffPanelsOptions) {
    this.subscriptions = [
      vscode.workspace.registerTextDocumentContentProvider(FILE_NAME_LANGUAGE_SCHEME, { provideTextDocumentContent: () => "" }),
      vscode.window.onDidChangeActiveColorTheme(() => this.onColorsChanged()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (COLOR_SETTINGS.some((setting) => event.affectsConfiguration(setting))) {
          this.onColorsChanged();
        }
      }),
    ];
  }

  /**
   * Highlights both sides, then shows them; lines not highlighted in time show plain and are coloured once they are,
   * and highlighting problems fall back to unstyled text. Releases the request at once when shut down or superseded by
   * a later `open` meanwhile; rejects when rendering fails, leaving the tab as it was, though lines still plain then
   * stay plain.
   */
  async open(request: TwoWayDiffRequest): Promise<void> {
    this.openHighlighting?.abort();
    // The shown comparison is about to be replaced, so highlighting it further is wasted work.
    this.cancelShownHighlighting();
    const highlighting = new AbortController();
    this.openHighlighting = highlighting;
    const generation = this.colorGeneration;

    const view = await this.highlightSides(request, highlighting.signal);
    const isSuperseded = this.openHighlighting !== highlighting;
    if (this.isDisposed || isSuperseded) {
      request.release();
      return;
    }
    this.openHighlighting = null;
    // A colour change meanwhile began to refresh the comparison this one replaces.
    this.cancelShownHighlighting();
    this.shownHighlighting = highlighting;
    this.show(request, view);
    if (generation !== this.colorGeneration) {
      void this.refresh();
    }
  }

  /**
   * Copies `<absolute path>:<line number>` for the right-side line number whose context menu item was picked; `target`
   * is the context VS Code passes, which has no line when the command runs from elsewhere.
   */
  async copyLinePath(target: unknown): Promise<void> {
    const line = parseResultLineMenuTarget(target);
    if (line === null) {
      return;
    }
    const shown = this.current;
    if (shown?.page !== line.page) {
      void vscode.window.showInformationMessage(DIFF_PAGE_CHANGED_MESSAGE);
      return;
    }
    const { result, workingCopy } = shown.request;
    const isShownLine = line.lineNumber <= result.text.split("\n").length;
    if (!isShownLine) {
      return;
    }
    if (workingCopy === undefined) {
      void vscode.window.showInformationMessage("The right side deletes this file, so its lines have no path to copy.");
      return;
    }
    await vscode.env.clipboard.writeText(`${workingCopy.fsPath}:${line.lineNumber}`);
  }

  dispose(): void {
    this.isDisposed = true;
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.openHighlighting?.abort();
    this.cancelShownHighlighting();
    this.current?.panel.dispose();
  }

  private cancelShownHighlighting(): void {
    this.shownHighlighting?.abort();
    this.shownHighlighting = null;
  }

  private show(request: TwoWayDiffRequest, view: ViewHighlights): void {
    const page = ++this.pageCount;
    const isNewPanel = this.current === null;
    const open = this.current ?? this.createPanel(request, page);
    const noFileDirections = new Set<FileDirection>();
    try {
      this.draw(open, request, view, page, noFileDirections);
    } catch (error) {
      this.cancelShownHighlighting();
      if (isNewPanel) {
        open.panel.dispose();
      } else {
        request.release();
      }
      throw error;
    }
    if (isNewPanel) {
      request.shown?.();
      return;
    }

    const previous = open.request;
    open.request = request;
    open.page = page;
    open.noFileDirections = noFileDirections;
    open.panel.title = request.title;
    open.panel.reveal(undefined, false);
    request.shown?.();
    previous.release();
  }

  private onColorsChanged(): void {
    this.colorGeneration += 1;
    void this.refresh();
  }

  /** Re-highlights the shown comparison in the new colours; skipped when the tab has moved on meanwhile. */
  private async refresh(): Promise<void> {
    const open = this.current;
    if (open === null) {
      return;
    }
    this.cancelShownHighlighting();
    const highlighting = new AbortController();
    this.shownHighlighting = highlighting;

    const shown = open.request;
    const view = await this.highlightSides(shown, highlighting.signal);
    // Closing the panel and opening another comparison cancel it too.
    const isStale = this.shownHighlighting !== highlighting;
    if (isStale) {
      return;
    }
    try {
      this.draw(open, shown, view, open.page, open.noFileDirections);
    } catch (error) {
      this.options.log(`Re-rendering ${shown.title} in the new colours failed. ${messageOf(error)}`);
    }
  }

  /** Puts `request` on the page as far as it is highlighted, and colours the rest once the background is done with it. */
  private draw(open: OpenPanel, request: TwoWayDiffRequest, view: ViewHighlights, page: number, noFileDirections: ReadonlySet<FileDirection>): void {
    const input = diffInputOf(request, view);
    const updates = new PageUpdates((update) => open.panel.webview.postMessage(update));
    open.panel.webview.html = this.render(open.panel.webview, request, input, page, noFileDirections);
    open.updates = updates;
    void recolorWhenDone(view, input, page, updates);
  }

  private createPanel(request: TwoWayDiffRequest, page: number): OpenPanel {
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      request.title,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, enableFindWidget: true, retainContextWhenHidden: true, localResourceRoots: [this.options.mediaRoot] },
    );
    const open: OpenPanel = { panel, request, page, noFileDirections: new Set(), updates: new PageUpdates(() => undefined) };
    this.current = open;

    const messages = panel.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message, open));
    panel.onDidDispose(() => {
      messages.dispose();
      if (this.current === open) {
        this.current = null;
        this.cancelShownHighlighting();
      }
      open.request.release();
    });
    return open;
  }

  private highlightSides(request: TwoWayDiffRequest, signal: AbortSignal): Promise<ViewHighlights> {
    return highlightForView({
      texts: [request.base.text, request.result.text],
      languageId: languageOf(request.languageUri),
      highlighter: this.options.highlighter,
      signal,
      title: request.title,
      log: this.options.log,
      failures: new HighlightFailures(this.options.log),
    });
  }

  private render(
    webview: vscode.Webview,
    request: TwoWayDiffRequest,
    input: TwoWayDiffInput,
    page: number,
    noFileDirections: ReadonlySet<FileDirection>,
  ): string {
    const { base, result } = request;
    return new HtmlTwoWayDiffRenderer().render(
      input,
      {
        assets: {
          styleUri: this.mediaUri(webview, "diff.css"),
          scriptUri: this.mediaUri(webview, "diff.js"),
          cspSource: webview.cspSource,
        },
        geometryScriptUri: this.mediaUri(webview, "diffGeometry.js"),
        overviewRulerScriptUri: this.mediaUri(webview, "overviewRuler.js"),
        codeCellsScriptUri: this.mediaUri(webview, "codeCells.js"),
        tooltipScriptUri: this.mediaUri(webview, "tooltip.js"),
        tooltipStyleUri: this.mediaUri(webview, "tooltip.css"),
        nonce: randomBytes(NONCE_BYTES).toString("base64"),
        cspSource: webview.cspSource,
        baseLabel: base.label,
        resultLabel: result.label,
        basePath: base.path,
        resultPath: result.path,
        title: request.title,
        page,
        ...(request.adjacentFiles === undefined ? {} : { fileList: neighboursOf(request.adjacentFiles, noFileDirections) }),
        ...(request.startAt === undefined ? {} : { startAt: request.startAt }),
      },
    );
  }

  private mediaUri(webview: vscode.Webview, fileName: string): string {
    return webview.asWebviewUri(vscode.Uri.joinPath(this.options.mediaRoot, fileName)).toString();
  }

  /**
   * The webview is untrusted input; anything but a well-formed message is dropped. So is a message the page of an
   * earlier comparison sent before it was replaced: it was meant for that comparison.
   */
  private async handleMessage(raw: unknown, open: OpenPanel): Promise<void> {
    const message = parsePanelMessage(raw);
    if (message === null || message.page !== open.page) {
      return;
    }
    const request = open.request;
    switch (message.type) {
      case "ready":
        return open.updates.onReady();
      case "openNative":
        return this.openNative(request);
      case "openAdjacentFile":
        return this.openAdjacentFile(open, message.direction);
      case "openWorkingCopy":
        return this.openWorkingCopy(request, message.line);
    }
  }

  private async openNative(request: TwoWayDiffRequest): Promise<void> {
    try {
      await request.openNative();
    } catch (error) {
      this.options.log(`Opening the VS Code diff failed for ${request.title}. ${messageOf(error)}`);
      void vscode.window.showErrorMessage("jw-differ could not open the VS Code diff editor.");
    }
  }

  /**
   * Opens the neighbouring file that way. Answers the page while it still shows: `noAdjacentFile` when the step found
   * no file to open, which the page then no longer offers, else `fileStepEnded`, so it drops its opening hint, unless a
   * newer step will answer instead.
   */
  private async openAdjacentFile(open: OpenPanel, direction: FileDirection): Promise<void> {
    const { request, page } = open;
    const openFile = request.adjacentFiles?.[direction];
    if (openFile === undefined) {
      return;
    }

    const fileStep = ++this.fileStepCount;
    const result = await this.stepToFile(request, direction, openFile);
    const isShown = !this.isDisposed && this.current === open && open.page === page;
    if (!isShown) {
      return;
    }
    if (result === "noFile") {
      // Sent even when a newer step is under way: it tells the page a fact about the list, that no file that way can
      // be shown, rather than ending a step. The page marks that direction as having no file, and says so only when
      // no hint for the other direction is up.
      open.noFileDirections.add(direction);
      void open.panel.webview.postMessage({ type: "noAdjacentFile", page, direction });
      return;
    }
    if (fileStep === this.fileStepCount) {
      void open.panel.webview.postMessage({ type: "fileStepEnded", page, direction });
    }
  }

  /** Takes the file step; a failure is logged and reported to the user, and stops the step. */
  private async stepToFile(request: TwoWayDiffRequest, direction: FileDirection, openFile: () => Promise<FileStepResult>): Promise<FileStepResult> {
    try {
      return await openFile();
    } catch (error) {
      this.options.log(`Opening the ${direction} file after ${request.title} failed. ${messageOf(error)}`);
      void vscode.window.showErrorMessage(`jw-differ could not open the ${direction} file. ${messageOf(error)}`);
      return "stopped";
    }
  }

  /**
   * Opens the working file editable in a tab of its own, not a preview the next file opened would replace, with the
   * cursor where right-side line `line` is now: past later commits and unsaved edits, or the nearest line.
   */
  private async openWorkingCopy(request: TwoWayDiffRequest, line: number): Promise<void> {
    const uri = request.workingCopy;
    if (uri === undefined) {
      void vscode.window.showInformationMessage("The right side deletes this file, so it has no working copy.");
      return;
    }

    try {
      if (!(await isFile(uri.fsPath))) {
        void vscode.window.showInformationMessage(`${request.result.path} is not in the working copy; it may have been deleted or renamed.`);
        return;
      }
      const document = await vscode.workspace.openTextDocument(uri);
      const target = correspondingLine(request.result.text, document.getText(), line);
      const cursor = new vscode.Position(target, 0);
      await vscode.window.showTextDocument(document, { preview: false, selection: new vscode.Range(cursor, cursor) });
    } catch (error) {
      this.options.log(`Opening the working copy of ${request.title} failed. ${messageOf(error)}`);
      void vscode.window.showErrorMessage(`jw-differ could not open the working copy. ${messageOf(error)}`);
    }
  }
}

/** The comparison as its page shows it. */
function diffInputOf(request: TwoWayDiffRequest, { highlights }: ViewHighlights): TwoWayDiffInput {
  const baseText = request.base.text;
  const resultText = request.result.text;
  const wordLevel = vscode.workspace.getConfiguration("jwDiffer").get<boolean>("wordLevelHighlighting", true);
  const [baseHighlight, resultHighlight] = highlights;
  return { diff: buildTwoWayDiff(baseText, resultText, { wordLevel }), baseText, resultText, baseHighlight, resultHighlight };
}

/** Sends the page drawn from `input` the colours it lacks; nothing when it lacks none, or they failed or were called off. */
async function recolorWhenDone({ rest }: ViewHighlights, input: TwoWayDiffInput, page: number, updates: PageUpdates): Promise<void> {
  const complete = await rest;
  if (complete === null) {
    return;
  }
  const [baseHighlight, resultHighlight] = complete;
  const update: RecolorUpdate = { type: "recolor", page, panes: recolorDiff(input, baseHighlight, resultHighlight) };
  updates.add(update);
}

/**
 * Messages the diff webview sends, each with the number of the page that sent it; `ready` says the page takes
 * messages. `line` counts the right side's lines from 0.
 */
type PanelMessage = { readonly page: number } & (
  | { readonly type: "ready" }
  | { readonly type: "openNative" }
  | { readonly type: "openAdjacentFile"; readonly direction: FileDirection }
  | { readonly type: "openWorkingCopy"; readonly line: number }
);

function parsePanelMessage(raw: unknown): PanelMessage | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const { type, direction, line, page } = raw as {
    readonly type?: unknown;
    readonly direction?: unknown;
    readonly line?: unknown;
    readonly page?: unknown;
  };
  if (typeof page !== "number") {
    return null;
  }
  if (type === "ready" || type === "openNative") {
    return { type, page };
  }
  if (type === "openWorkingCopy") {
    const isLine = typeof line === "number" && Number.isInteger(line) && line >= 0;
    return isLine ? { type, line, page } : null;
  }
  const isFileDirection = direction === "previous" || direction === "next";
  return type === "openAdjacentFile" && isFileDirection ? { type, direction, page } : null;
}

/** The right-side line number a context menu item was picked on, and the page that showed it. */
interface ResultLineMenuTarget {
  readonly page: number;
  /** Counted from 1, as the pane shows it. */
  readonly lineNumber: number;
}

/**
 * Returns the line number a menu item was picked on, or null when `value` is not the context of one. VS Code adds its
 * own keys, such as `webview`, so other fields are allowed.
 */
function parseResultLineMenuTarget(value: unknown): ResultLineMenuTarget | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { webviewSection, page, lineNumber } = value as {
    readonly webviewSection?: unknown;
    readonly page?: unknown;
    readonly lineNumber?: unknown;
  };
  if (webviewSection !== RESULT_LINE_NUMBER_MENU_SECTION || typeof page !== "number") {
    return null;
  }
  const isLineNumber = typeof lineNumber === "number" && Number.isInteger(lineNumber) && lineNumber >= 1;
  return isLineNumber ? { page, lineNumber } : null;
}

/**
 * The language VS Code gives the document at `uri`, or for a file that cannot open, as one deleted from the working
 * tree, the language it gives the file's name. VS Code exposes language detection only through an opened document;
 * the cache keeps such documents until closed.
 */
async function languageOf(uri: vscode.Uri): Promise<string> {
  try {
    return (await vscode.workspace.openTextDocument(uri)).languageId;
  } catch (error) {
    if (uri.scheme !== "file") {
      throw error;
    }
    return (await vscode.workspace.openTextDocument(uri.with({ scheme: FILE_NAME_LANGUAGE_SCHEME }))).languageId;
  }
}

/** The neighbouring files the page offers: those the list has, less the directions where a step found none to open. */
function neighboursOf(adjacentFiles: AdjacentFiles, noFileDirections: ReadonlySet<FileDirection>): FileListNeighbours {
  return {
    hasPrevious: adjacentFiles.previous !== undefined && !noFileDirections.has("previous"),
    hasNext: adjacentFiles.next !== undefined && !noFileDirections.has("next"),
  };
}

/**
 * False for a missing path, or one that is no longer a file, such as a directory now in its place. Only the disk
 * counts: a file deleted while open with unsaved edits is gone too.
 */
async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
