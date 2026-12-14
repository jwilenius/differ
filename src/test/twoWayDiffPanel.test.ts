import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { HighlightOptions } from "../highlight/textMateHighlighter";
import { DIFF_PAGE_CHANGED_MESSAGE, TwoWayDiffPanels, type FileStepResult, type TwoWayDiffRequest } from "../host/vscode/twoWayDiffPanel";
import { HIGHLIGHT_TIMEOUT_MS, TOKENIZE_TIME_BUDGET_MS, type TextHighlighter } from "../host/vscode/viewHighlighting";
import type { HighlightedText } from "../model/syntaxTokens";
import { ControlledHighlighter, RED as RED_COLOR, type ControlledRun } from "./controlledHighlighter";
import { ColorThemeKind, changeColorThemeKind, changeConfiguration, resetVscodeMock, vscodeMock, type FakeWebviewPanel } from "./vscodeMock";

const MEDIA_ROOT = vscode.Uri.file("/extension/media");
const BLUE: HighlightedText = { styles: [{ color: "#0000ff", fontStyle: 0 }], lines: [[{ length: 3, styleIndex: 0 }], [{ length: 0, styleIndex: 0 }]] };
const RED: HighlightedText = { styles: [{ color: "#ff0000", fontStyle: 0 }], lines: BLUE.lines };

interface RecordingHighlighter extends TextHighlighter {
  readonly calls: { readonly text: string; readonly languageId: string }[];
  readonly options: (HighlightOptions | undefined)[];
}

function highlighter(highlight: (text: string) => Promise<HighlightedText>): RecordingHighlighter {
  const calls: { text: string; languageId: string }[] = [];
  const options: (HighlightOptions | undefined)[] = [];
  return {
    calls,
    options,
    highlight: (text, languageId, highlightOptions) => {
      calls.push({ text, languageId });
      options.push(highlightOptions);
      return highlight(text);
    },
  };
}

interface Deferred {
  readonly promise: Promise<HighlightedText>;
  readonly resolve: (highlight: HighlightedText) => void;
}

function deferred(): Deferred {
  let resolve: (highlight: HighlightedText) => void = () => undefined;
  const promise = new Promise<HighlightedText>((finish) => (resolve = finish));
  return { promise, resolve };
}

/** A file step that records its name and ends the way given. */
function step(opened: string[], name: string, result: FileStepResult = "opened"): () => Promise<FileStepResult> {
  return () => {
    opened.push(name);
    return Promise.resolve(result);
  };
}

/** Lets pending promise callbacks and `setImmediate` work run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A side whose label throws, so rendering fails after highlighting succeeded. */
function unrenderable(side: TwoWayDiffRequest["base"]): TwoWayDiffRequest["base"] {
  return {
    uri: side.uri,
    text: side.text,
    path: side.path,
    get label(): string {
      throw new Error("render broke");
    },
  };
}

function request(changes: Partial<TwoWayDiffRequest> = {}): TwoWayDiffRequest & { nativeOpens: number; releases: number } {
  const result = {
    title: "app.ts (1807da6c ↔ 2 selected commits)",
    base: { uri: vscode.Uri.from({ scheme: "jw-differ-history", path: "/b/src/app.ts" }), text: "old\n", label: "1807da6c", path: "src/app.ts" },
    result: { uri: vscode.Uri.from({ scheme: "jw-differ-history", path: "/r/src/app.ts" }), text: "new\n", label: "2 selected commits", path: "src/app.ts" },
    languageUri: vscode.Uri.from({ scheme: "jw-differ-history", path: "/r/src/app.ts" }),
    nativeOpens: 0,
    releases: 0,
    openNative: () => {
      result.nativeOpens += 1;
      return Promise.resolve();
    },
    release: () => void (result.releases += 1),
    ...changes,
  };
  return result;
}

function onlyPanel(): FakeWebviewPanel {
  expect(vscodeMock.webviewPanels).toHaveLength(1);
  return vscodeMock.webviewPanels[0];
}

/** The number of the diff page the panel shows, which its script stamps on every message. */
function shownPage(): number {
  return Number(/id="diff" data-page="(\d+)"/.exec(onlyPanel().webview.html)?.[1]);
}

/** Delivers a message as the diff page the panel shows posts it. */
function post(message: Readonly<Record<string, unknown>>): void {
  onlyPanel().webview.fireDidReceiveMessage({ ...message, page: shownPage() });
}

describe("TwoWayDiffPanels", () => {
  let logged: string[];

  beforeEach(() => {
    resetVscodeMock();
    vscodeMock.languageIds.set(".ts", "typescript");
    logged = [];
  });

  afterEach(() => vi.useRealTimers());

  function panels(textHighlighter: TextHighlighter): TwoWayDiffPanels {
    return new TwoWayDiffPanels({ mediaRoot: MEDIA_ROOT, highlighter: textHighlighter, log: (message) => logged.push(message) });
  }

  it("opens an active editor panel with scripts limited to the media folder", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request());

    const panel = onlyPanel();
    expect(panel.viewType).toBe("jwDiffer.twoWayDiff");
    expect(panel.title).toBe("app.ts (1807da6c ↔ 2 selected commits)");
    expect(panel.showOptions).toEqual({ viewColumn: vscode.ViewColumn.Active, preserveFocus: false });
    expect(panel.options.enableScripts).toBe(true);
    expect(panel.options.localResourceRoots).toEqual([MEDIA_ROOT]);
  });

  it("offers VS Code's find widget, so Ctrl+F searches both sides of the diff", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request());

    expect(onlyPanel().options.enableFindWidget).toBe(true);
  });

  it("renders both sides with a nonce-guarded content security policy", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request());

    const html = onlyPanel().webview.html;
    const nonce = /script-src 'nonce-([^']+)'/.exec(html)?.[1];
    expect(nonce).toMatch(/^[A-Za-z0-9+/=_-]{16,}$/);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain(`<script nonce="${nonce}" src="vscode-webview-resource:/extension/media/diffGeometry.js"`);
    expect(html).toContain(`<script nonce="${nonce}" src="vscode-webview-resource:/extension/media/tooltip.js"`);
    expect(html).toContain(`<script nonce="${nonce}" src="vscode-webview-resource:/extension/media/diff.js"`);
    expect(html).toContain("vscode-webview-resource:/extension/media/diff.css");
    expect(html).toContain("vscode-webview-resource:/extension/media/tooltip.css");
    expect(html).toContain("1807da6c");
    expect(html).toContain("2 selected commits");
    expect(html).toContain("1 difference");
  });

  it("highlights both sides in the language VS Code assigns the language document", async () => {
    const recording = highlighter(() => Promise.resolve(BLUE));

    await panels(recording).open(request());

    expect(recording.calls).toEqual([{ text: "old\n", languageId: "typescript" }, { text: "new\n", languageId: "typescript" }]);
    expect(onlyPanel().webview.html).toContain("#0000ff");
  });

  it("highlights a deleted file in the language VS Code gives its name", async () => {
    vscodeMock.openFileDocument = (uri) => {
      throw new Error(`Unable to resolve nonexistent file '${uri.fsPath}'`);
    };
    const recording = highlighter(() => Promise.resolve(BLUE));

    await panels(recording).open(request({ languageUri: vscode.Uri.file("/repo/src/gone.ts") }));

    expect(recording.calls.map((call) => call.languageId)).toEqual(["typescript", "typescript"]);
    expect(logged).toEqual([]);
  });

  it("falls back to unstyled text and logs when highlighting fails", async () => {
    await panels(highlighter(() => Promise.reject(new Error("grammar broke")))).open(request());

    const html = onlyPanel().webview.html;
    expect(html).toContain("old");
    expect(html).not.toContain("#0000ff");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("grammar broke");
  });

  it("opens the native diff when the webview asks", async () => {
    const opened = request();
    await panels(highlighter(() => Promise.resolve(BLUE))).open(opened);

    post({ type: "ready" });
    post({ type: "openNative" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(opened.nativeOpens).toBe(1);
  });

  it("reports a failed native diff instead of rejecting", async () => {
    const opened = request({ openNative: () => Promise.reject(new Error("no editor")) });
    await panels(highlighter(() => Promise.resolve(BLUE))).open(opened);

    post({ type: "openNative" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(vscodeMock.messages).toEqual([{ level: "error", text: "jw-differ could not open the VS Code diff editor." }]);
    expect(logged[0]).toContain("no editor");
  });

  it("publishes a diff's neighbouring files with the diff", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request({ adjacentFiles: { next: step([], "next") }, startAt: "last" }));

    const webview = onlyPanel().webview;
    expect(webview.html).toContain(`data-files="{&quot;hasPrevious&quot;:false,&quot;hasNext&quot;:true}"`);
    expect(webview.html).toContain(`data-start-at="last"`);
    expect(webview.postedSinceHtml).toEqual([]);
  });

  it("redraws a diff in new colours with its neighbouring files", async () => {
    let colors = BLUE;
    await panels(highlighter(() => Promise.resolve(colors))).open(request({ adjacentFiles: { next: step([], "next") } }));

    colors = RED;
    changeColorThemeKind(ColorThemeKind.Light);
    await vi.waitFor(() => expect(onlyPanel().webview.html).toContain("#ff0000"));

    expect(onlyPanel().webview.html).toContain(`data-files="{&quot;hasPrevious&quot;:false,&quot;hasNext&quot;:true}"`);
  });

  it("tells the page when a step finds no file to open that way, and when one ends leaving the page shown", async () => {
    const opened: string[] = [];
    await panels(highlighter(() => Promise.resolve(BLUE))).open(
      request({ adjacentFiles: { previous: step(opened, "previous", "stopped"), next: step(opened, "next", "noFile") } }),
    );

    post({ type: "openAdjacentFile", direction: "previous" });
    await settle();
    post({ type: "openAdjacentFile", direction: "next" });
    await settle();

    expect(opened).toEqual(["previous", "next"]);
    expect(onlyPanel().webview.postedSinceHtml).toEqual([
      { type: "fileStepEnded", page: shownPage(), direction: "previous" },
      { type: "noAdjacentFile", page: shownPage(), direction: "next" },
    ]);
  });

  it("answers only the latest step, so a step it stopped does not end the newer step's opening hint", async () => {
    const answers: ((result: FileStepResult) => void)[] = [];
    const pendingStep = (): Promise<FileStepResult> => new Promise((resolve) => answers.push(resolve));
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request({ adjacentFiles: { next: pendingStep } }));

    post({ type: "openAdjacentFile", direction: "next" });
    post({ type: "openAdjacentFile", direction: "next" });
    answers[0]?.("stopped");
    await settle();

    expect(onlyPanel().webview.postedSinceHtml).toEqual([]);

    answers[1]?.("stopped");
    await settle();

    expect(onlyPanel().webview.postedSinceHtml).toEqual([{ type: "fileStepEnded", page: shownPage(), direction: "next" }]);
  });

  it("tells the page a step ended when the file it opened shows elsewhere, as in VS Code's diff editor", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request({ adjacentFiles: { next: step([], "next", "opened") } }));

    post({ type: "openAdjacentFile", direction: "next" });
    await settle();

    expect(onlyPanel().webview.postedSinceHtml).toEqual([{ type: "fileStepEnded", page: shownPage(), direction: "next" }]);
  });

  it("no longer offers a direction where a step found no file when new colours redraw the same diff", async () => {
    let colors = BLUE;
    await panels(highlighter(() => Promise.resolve(colors))).open(
      request({ adjacentFiles: { previous: step([], "previous"), next: step([], "next", "noFile") } }),
    );
    post({ type: "openAdjacentFile", direction: "next" });
    await settle();

    colors = RED;
    changeColorThemeKind(ColorThemeKind.Light);
    await vi.waitFor(() => expect(onlyPanel().webview.html).toContain("#ff0000"));

    expect(onlyPanel().webview.html).toContain(`data-files="{&quot;hasPrevious&quot;:true,&quot;hasNext&quot;:false}"`);
  });

  it("offers both directions again for the next diff the tab shows", async () => {
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(request({ adjacentFiles: { previous: step([], "previous", "noFile"), next: step([], "next") } }));
    post({ type: "openAdjacentFile", direction: "previous" });
    await settle();

    await diffPanels.open(request({ adjacentFiles: { previous: step([], "previous"), next: step([], "next") } }));

    expect(onlyPanel().webview.html).toContain(`data-files="{&quot;hasPrevious&quot;:true,&quot;hasNext&quot;:true}"`);
  });

  it("tells no page that a step found no file once the tab shows another diff or has closed", async () => {
    const finishes: ((result: FileStepResult) => void)[] = [];
    const held = (): Pick<TwoWayDiffRequest, "adjacentFiles"> => ({
      adjacentFiles: { next: () => new Promise((resolve) => finishes.push(resolve)) },
    });
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(request(held()));
    post({ type: "openAdjacentFile", direction: "next" });
    await diffPanels.open(request(held()));
    post({ type: "openAdjacentFile", direction: "next" });
    const panel = onlyPanel();
    const posted = panel.webview.postedSinceHtml.length;

    finishes[0]("noFile");
    await settle();
    expect(panel.webview.postedSinceHtml).toHaveLength(posted);

    panel.dispose();
    finishes[1]("noFile");
    await settle();
    expect(panel.webview.postedSinceHtml).toHaveLength(posted);
  });

  it("publishes no file list for a diff without one", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request());

    expect(onlyPanel().webview.html).not.toContain("data-files");
  });

  it("opens the next or previous file when the webview asks", async () => {
    const opened: string[] = [];
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request({ adjacentFiles: { previous: step(opened, "previous"), next: step(opened, "next") } }));

    post({ type: "openAdjacentFile", direction: "next" });
    post({ type: "openAdjacentFile", direction: "previous" });
    post({ type: "openAdjacentFile", direction: "sideways" });
    await settle();

    expect(opened).toEqual(["next", "previous"]);
  });

  it("drops a message the page of a replaced diff sent, so its step never moves on from the shown file", async () => {
    const opened: string[] = [];
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(request({ adjacentFiles: { next: step(opened, "after first") } }));
    const firstPage = shownPage();
    await diffPanels.open(request({ adjacentFiles: { next: step(opened, "after second") } }));

    onlyPanel().webview.fireDidReceiveMessage({ type: "openAdjacentFile", direction: "next", page: firstPage });
    onlyPanel().webview.fireDidReceiveMessage({ type: "openAdjacentFile", direction: "next" });
    await settle();
    expect(opened).toEqual([]);

    post({ type: "openAdjacentFile", direction: "next" });
    await settle();
    expect(shownPage()).not.toBe(firstPage);
    expect(opened).toEqual(["after second"]);
  });

  it("keeps the page number when new colours redraw the same diff", async () => {
    let colors = BLUE;
    await panels(highlighter(() => Promise.resolve(colors))).open(request());
    const page = shownPage();
    expect(page).toBeGreaterThan(0);

    colors = RED;
    changeColorThemeKind(ColorThemeKind.Light);
    await vi.waitFor(() => expect(onlyPanel().webview.html).toContain("#ff0000"));

    expect(shownPage()).toBe(page);
  });

  it("ignores a file step the shown diff cannot take", async () => {
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request());

    post({ type: "openAdjacentFile", direction: "next" });
    await settle();

    expect(vscodeMock.messages).toEqual([]);
    expect(logged).toEqual([]);
  });

  it("reports a file that cannot be opened instead of rejecting", async () => {
    const failing = () => Promise.reject(new Error("This comparison is no longer available."));
    await panels(highlighter(() => Promise.resolve(BLUE))).open(request({ adjacentFiles: { next: failing } }));

    post({ type: "openAdjacentFile", direction: "next" });
    await settle();

    expect(vscodeMock.messages).toEqual([
      { level: "error", text: "jw-differ could not open the next file. This comparison is no longer available." },
    ]);
    expect(logged[0]).toContain("This comparison is no longer available.");
    expect(onlyPanel().webview.postedSinceHtml).toEqual([{ type: "fileStepEnded", page: shownPage(), direction: "next" }]);
  });

  it("releases its documents once when the panel closes", async () => {
    const opened = request();
    await panels(highlighter(() => Promise.resolve(BLUE))).open(opened);

    onlyPanel().dispose();
    post({ type: "openNative" });

    expect(opened.releases).toBe(1);
    expect(opened.nativeOpens).toBe(0);
  });

  it("reuses one tab for the next file, like VS Code's preview diff, and releases the file it replaced", async () => {
    const first = request();
    const second = request({ title: "util.ts (1807da6c ↔ 2 selected commits)" });
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(first);

    await diffPanels.open(second);

    const panel = onlyPanel();
    expect(panel.title).toBe("util.ts (1807da6c ↔ 2 selected commits)");
    expect(panel.revealCount).toBe(1);
    expect([first.releases, second.releases]).toEqual([1, 0]);
  });

  it("tells each request when the tab shows it, before releasing the file it replaced", async () => {
    const events: string[] = [];
    const tracked = (name: string): TwoWayDiffRequest => request({
      shown: () => void events.push(`${name} shown`),
      release: () => void events.push(`${name} released`),
    });
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(tracked("first"));
    await diffPanels.open(tracked("second"));

    onlyPanel().dispose();

    expect(events).toEqual(["first shown", "second shown", "first released", "second released"]);
  });

  it("never reports a file shown when rendering it fails", async () => {
    const events: string[] = [];
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(request());
    const failing = request({ shown: () => void events.push("shown"), release: () => void events.push("released") });

    await expect(diffPanels.open({ ...failing, base: unrenderable(failing.base) })).rejects.toThrow("render broke");

    expect(events).toEqual(["released"]);
  });

  it("sends the native-diff request for the file the reused tab currently shows", async () => {
    const first = request();
    const second = request();
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(first);
    await diffPanels.open(second);

    post({ type: "openNative" });
    await new Promise((resolve) => setImmediate(resolve));

    expect([first.nativeOpens, second.nativeOpens]).toEqual([0, 1]);
  });

  it("closes every open panel on dispose", async () => {
    const first = request();
    const second = request();
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(first);
    await diffPanels.open(second);

    diffPanels.dispose();

    expect(vscodeMock.webviewPanels.every((panel) => panel.isDisposed)).toBe(true);
    expect([first.releases, second.releases]).toEqual([1, 1]);
  });

  it("opens nothing and releases the request when disposed while highlighting", async () => {
    const pending: ((highlight: HighlightedText) => void)[] = [];
    const diffPanels = panels(highlighter(() => new Promise((resolve) => pending.push(resolve))));
    const opened = request();
    const opening = diffPanels.open(opened);
    await new Promise((resolve) => setImmediate(resolve));

    diffPanels.dispose();
    pending.forEach((finish) => finish(BLUE));
    await opening;

    expect(vscodeMock.webviewPanels).toEqual([]);
    expect(opened.releases).toBe(1);
  });

  it("shows the latest file when an earlier open finishes highlighting after it", async () => {
    const pending = new Map<string, Deferred>();
    const recording = highlighter((text) => {
      const highlight = deferred();
      pending.set(text, highlight);
      return highlight.promise;
    });
    const diffPanels = panels(recording);
    const first = request();
    const second = request({ title: "util.ts", base: { ...request().base, text: "two-old\n" }, result: { ...request().result, text: "two-new\n" } });
    const openingFirst = diffPanels.open(first);
    const openingSecond = diffPanels.open(second);
    await settle();

    ["two-old\n", "two-new\n"].forEach((text) => pending.get(text)?.resolve(BLUE));
    await openingSecond;
    ["old\n", "new\n"].forEach((text) => pending.get(text)?.resolve(BLUE));
    await openingFirst;

    expect(onlyPanel().title).toBe("util.ts");
    expect([first.releases, second.releases]).toEqual([1, 0]);
    expect(recording.options[0]?.signal?.aborted).toBe(true);
    expect(recording.options[2]?.signal?.aborted).toBe(false);
  });

  describe("highlighting that takes longer than the view waits", () => {
    const BASE_TEXT = "same\nold";
    const RESULT_TEXT = "same\nnew";
    const GREEN = "#00ff00";
    let textMate: ControlledHighlighter;
    let diffPanels: TwoWayDiffPanels;

    beforeEach(() => {
      vi.useFakeTimers();
      textMate = new ControlledHighlighter();
      diffPanels = panels(textMate);
    });

    function slowRequest(changes: Partial<TwoWayDiffRequest> = {}): ReturnType<typeof request> {
      const { base, result } = request();
      return request({ base: { ...base, text: BASE_TEXT }, result: { ...result, text: RESULT_TEXT }, ...changes });
    }

    /** Opens a diff whose sides have only their first line coloured when the wait is over. */
    async function openPartlyColoured(changes: Partial<TwoWayDiffRequest> = {}): Promise<void> {
      const opening = diffPanels.open(slowRequest(changes));
      await vi.advanceTimersByTimeAsync(0);
      textMate.runs.slice(-2).forEach((run) => run.startTokenizing(1));
      await vi.advanceTimersByTimeAsync(TOKENIZE_TIME_BUDGET_MS);
      await opening;
    }

    async function finishRuns(runs: readonly ControlledRun[], color = RED_COLOR): Promise<void> {
      runs.forEach((run) => run.finish(color));
      await vi.advanceTimersByTimeAsync(0);
    }

    const secondLine = (pane: string, text: string): object => ({
      pane,
      styles: `.tk-${pane}-1{color:${RED_COLOR}}`,
      lines: [{ line: 1, html: `<span class="word"><span class="tk-${pane}-1">${text}</span></span>` }],
    });
    const recolor = (page: number): object => ({ type: "recolor", page, panes: [secondLine("base", "old"), secondLine("result", "new")] });

    it("shows the lines done so far, then colours the others in the page shown", async () => {
      await openPartlyColoured();
      const { webview } = onlyPanel();
      expect(webview.html).toContain(RED_COLOR);
      post({ type: "ready" });
      expect(webview.postedSinceHtml).toEqual([]);

      await finishRuns(textMate.runs);

      expect(webview.postedSinceHtml).toEqual([recolor(shownPage())]);
      expect(webview.htmlWrites).toBe(1);
      expect(logged).toEqual([
        "Syntax highlighting (typescript): 2 of 4 lines shown plain after 2000 ms; highlighting them in the background.",
        "Syntax highlighting (typescript): background highlighting of 2 lines completed after 2000 ms.",
      ]);
    });

    it("shows plain text when the grammar does not load in time, and colours it once it has", async () => {
      const opening = diffPanels.open(slowRequest());
      await vi.advanceTimersByTimeAsync(HIGHLIGHT_TIMEOUT_MS);
      await opening;
      post({ type: "ready" });
      expect(onlyPanel().webview.html).not.toContain(RED_COLOR);

      await finishRuns(textMate.runs);

      expect(onlyPanel().webview.postedSinceHtml).toMatchObject([{ type: "recolor", panes: [{ lines: [{ line: 0 }, { line: 1 }] }, { lines: [{ line: 0 }, { line: 1 }] }] }]);
    });

    it("holds the colours back until the page takes messages, and sends them again to a page that loaded anew", async () => {
      await openPartlyColoured();
      const { webview } = onlyPanel();

      await finishRuns(textMate.runs);
      webview.fireDidReceiveMessage({ type: "ready", page: shownPage() + 1 });
      expect(webview.postedSinceHtml).toEqual([]);

      post({ type: "ready" });
      expect(webview.postedSinceHtml).toEqual([recolor(shownPage())]);
      post({ type: "ready" });
      expect(webview.postedSinceHtml).toEqual([recolor(shownPage()), recolor(shownPage())]);
    });

    it("sends nothing and keeps the page when the background highlighting fails", async () => {
      await openPartlyColoured();
      post({ type: "ready" });

      textMate.runs[0].fail("engine broke");
      await vi.advanceTimersByTimeAsync(0);

      expect(onlyPanel().webview.postedSinceHtml).toEqual([]);
      expect(logged[1]).toContain("engine broke");
      expect(textMate.runs[1].signal?.aborted).toBe(true);
    });

    it.each([
      ["closing the tab", () => onlyPanel().dispose()],
      ["shutting down", () => diffPanels.dispose()],
    ])("is called off by %s", async (_label, close) => {
      await openPartlyColoured();
      const { webview } = onlyPanel();
      post({ type: "ready" });

      close();
      expect(textMate.runs.map((run) => run.signal?.aborted)).toEqual([true, true]);
      await finishRuns(textMate.runs);

      expect(webview.postedSinceHtml).toEqual([]);
      expect(logged).toHaveLength(1);
    });

    it("is called off by the next file, which never gets the colours of the one before", async () => {
      await openPartlyColoured();
      const replaced = [...textMate.runs];

      await openPartlyColoured({ title: "util.ts" });
      post({ type: "ready" });
      expect(replaced.map((run) => run.signal?.aborted)).toEqual([true, true]);
      await finishRuns(replaced, GREEN);
      expect(onlyPanel().webview.postedSinceHtml).toEqual([]);

      await finishRuns(textMate.runs.slice(2));
      expect(onlyPanel().webview.postedSinceHtml).toEqual([recolor(shownPage())]);
    });

    it("calls off the refresh of a file replaced while a theme change refreshed it", async () => {
      await openPartlyColoured();
      const opening = diffPanels.open(slowRequest({ title: "util.ts" }));
      await vi.advanceTimersByTimeAsync(0);
      const nextFile = textMate.runs.slice(2);

      changeColorThemeKind(ColorThemeKind.Light);
      await vi.advanceTimersByTimeAsync(0);
      const refresh = textMate.runs.slice(4);
      expect(refresh.map((run) => run.signal?.aborted)).toEqual([false, false]);
      await finishRuns(nextFile);
      await opening;

      expect(onlyPanel().title).toBe("util.ts");
      expect(refresh.map((run) => run.signal?.aborted)).toEqual([true, true]);
    });

    it("starts again in the new colours when the theme changes, dropping the old ones", async () => {
      await openPartlyColoured();
      const { webview } = onlyPanel();
      post({ type: "ready" });
      const replaced = [...textMate.runs];

      changeColorThemeKind(ColorThemeKind.Light);
      await vi.advanceTimersByTimeAsync(0);
      expect(replaced.map((run) => run.signal?.aborted)).toEqual([true, true]);
      await finishRuns(replaced);
      expect(webview.postedSinceHtml).toEqual([]);

      await finishRuns(textMate.runs.slice(2), GREEN);
      expect(webview.html).toContain(GREEN);
      expect(webview.html).not.toContain(RED_COLOR);
      expect(webview.postedSinceHtml).toEqual([]);
    });
  });

  it("re-highlights the shown file when the colour theme or token colours change", async () => {
    let colors = BLUE;
    const recording = highlighter(() => Promise.resolve(colors));
    const diffPanels = panels(recording);
    const opened = request();
    await diffPanels.open(opened);

    colors = RED;
    changeColorThemeKind(ColorThemeKind.Light);
    await vi.waitFor(() => expect(onlyPanel().webview.html).toContain("#ff0000"));
    colors = BLUE;
    changeConfiguration("editor.tokenColorCustomizations", { textMateRules: [] });
    await vi.waitFor(() => expect(onlyPanel().webview.html).toContain("#0000ff"));

    expect(recording.calls).toHaveLength(6);
    expect(opened.releases).toBe(0);
  });

  it("ignores unrelated and theme-name setting changes, and colour changes once disposed", async () => {
    const recording = highlighter(() => Promise.resolve(BLUE));
    const diffPanels = panels(recording);
    await diffPanels.open(request());

    changeConfiguration("jwDiffer.wordLevelHighlighting", false);
    // The active-theme event, not the setting, reports a theme switch.
    changeConfiguration("workbench.colorTheme", "Default Light Modern");
    diffPanels.dispose();
    changeColorThemeKind(ColorThemeKind.Light);
    await settle();

    expect(recording.calls).toHaveLength(2);
  });

  it("closes a new tab and releases the request exactly once when rendering fails", async () => {
    const opened = request();
    const failing = { ...opened, base: unrenderable(opened.base) };

    await expect(panels(highlighter(() => Promise.resolve(BLUE))).open(failing)).rejects.toThrow("render broke");

    expect(onlyPanel().isDisposed).toBe(true);
    expect(opened.releases).toBe(1);
  });

  it("keeps the shown file when rendering the next one fails, releasing only the failed request", async () => {
    const first = request();
    const second = request({ title: "util.ts" });
    const failing = { ...second, base: unrenderable(second.base) };
    const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
    await diffPanels.open(first);

    await expect(diffPanels.open(failing)).rejects.toThrow("render broke");

    expect(onlyPanel().title).toBe("app.ts (1807da6c ↔ 2 selected commits)");
    expect(onlyPanel().isDisposed).toBe(false);
    expect([first.releases, second.releases]).toEqual([0, 1]);
  });

  it("re-highlights a file whose highlighting started before a colour change once it is shown", async () => {
    const pending: Deferred[] = [];
    const recording = highlighter(() => {
      const highlight = deferred();
      pending.push(highlight);
      return highlight.promise;
    });
    const opening = panels(recording).open(request());
    await settle();

    changeColorThemeKind(ColorThemeKind.Light);
    pending.forEach((highlight) => highlight.resolve(BLUE));
    await opening;
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    pending.slice(2).forEach((highlight) => highlight.resolve(RED));

    await vi.waitFor(() => expect(onlyPanel().webview.html).toContain("#ff0000"));
  });

  it("drops a colour refresh when another file replaced the shown one meanwhile", async () => {
    const pending = new Map<string, Deferred>();
    const recording = highlighter((text) => {
      const highlight = deferred();
      pending.set(text, highlight);
      return highlight.promise;
    });
    const diffPanels = panels(recording);
    const first = request();
    const opening = diffPanels.open(first);
    await settle();
    ["old\n", "new\n"].forEach((text) => pending.get(text)?.resolve(BLUE));
    await opening;

    changeColorThemeKind(ColorThemeKind.Light);
    await settle();
    const refreshSignal = recording.options[2]?.signal;
    const second = request({ title: "util.ts", base: { ...first.base, text: "two-old\n" }, result: { ...first.result, text: "two-new\n" } });
    const openingSecond = diffPanels.open(second);
    await settle();
    ["two-old\n", "two-new\n"].forEach((text) => pending.get(text)?.resolve(BLUE));
    await openingSecond;
    ["old\n", "new\n"].forEach((text) => pending.get(text)?.resolve(RED));
    await settle();

    expect(refreshSignal?.aborted).toBe(true);
    expect(onlyPanel().title).toBe("util.ts");
    expect(onlyPanel().webview.html).not.toContain("#ff0000");
    expect([first.releases, second.releases]).toEqual([1, 0]);
  });

  it("leaves no highlight timer behind once highlighting finished", async () => {
    vi.useFakeTimers();

    await panels(highlighter(() => Promise.resolve(BLUE))).open(request());

    expect(vi.getTimerCount()).toBe(0);
  });

  describe("working copy", () => {
    let directory: string;

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), "jw-differ-working-copy-"));
      vscodeMock.openFileDocument = (uri) => ({ uri, getText: () => fs.readFileSync(uri.fsPath, "utf8") }) as unknown as vscode.TextDocument;
    });

    afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

    /** The working file of `src/app.ts`, holding `text`. */
    function workingCopy(text: string): vscode.Uri {
      const filePath = path.join(directory, "app.ts");
      fs.writeFileSync(filePath, text);
      return vscode.Uri.file(filePath);
    }

    /** Opens a diff with `changes` and sends the message F4 posts for `line`. */
    async function pressF4(changes: Partial<TwoWayDiffRequest>, line: unknown): Promise<void> {
      await panels(highlighter(() => Promise.resolve(BLUE))).open(request(changes));
      post({ type: "openWorkingCopy", line });
    }

    function rightSide(text: string): TwoWayDiffRequest["result"] {
      return { ...request().result, text };
    }

    /** The line each shown document's cursor was put on. */
    function shownLines(): number[] {
      return vscodeMock.shownDocuments.map(({ options }) => (options?.selection as vscode.Range).start.line);
    }

    it("opens the working file at the same line when the right side matches it, editable in a tab of its own", async () => {
      const uri = workingCopy("a\nb\nc\n");

      await pressF4({ result: rightSide("a\nb\nc\n"), workingCopy: uri }, 2);

      await vi.waitFor(() => expect(vscodeMock.shownDocuments).toHaveLength(1));
      const [{ document, options }] = vscodeMock.shownDocuments;
      expect(document.uri.fsPath).toBe(uri.fsPath);
      expect(options).toEqual({ preview: false, selection: new vscode.Range(new vscode.Position(2, 0), new vscode.Position(2, 0)) });
    });

    it("follows the line to where later commits and edits moved it", async () => {
      const uri = workingCopy("added 1\nadded 2\na\nb\nc\nd\n");

      await pressF4({ result: rightSide("a\nremoved\nb\nc\nd\n"), workingCopy: uri }, 3);

      await vi.waitFor(() => expect(shownLines()).toEqual([4]));
    });

    it("maps onto the editor's unsaved text, not the file on disk", async () => {
      const uri = workingCopy("a\nb\n");
      vscodeMock.openFileDocument = (opened) => ({ uri: opened, getText: () => "typed\na\nb\n" }) as unknown as vscode.TextDocument;

      await pressF4({ result: rightSide("a\nb\n"), workingCopy: uri }, 1);

      await vi.waitFor(() => expect(shownLines()).toEqual([2]));
    });

    it("goes to the nearest line when the line is gone from the working file", async () => {
      const uri = workingCopy("a");

      await pressF4({ result: rightSide("a\nb\nc"), workingCopy: uri }, 2);

      await vi.waitFor(() => expect(shownLines()).toEqual([0]));
    });

    it("says so when the working file was deleted or renamed", async () => {
      const uri = vscode.Uri.file(path.join(directory, "gone.ts"));

      await pressF4({ workingCopy: uri }, 0);

      await vi.waitFor(() => expect(vscodeMock.messages).toHaveLength(1));
      expect(vscodeMock.messages).toEqual([
        { level: "information", text: "src/app.ts is not in the working copy; it may have been deleted or renamed." },
      ]);
      expect(vscodeMock.shownDocuments).toEqual([]);
    });

    it("says so when the right side deletes the file", async () => {
      await pressF4({}, 0);
      await settle();

      expect(vscodeMock.messages).toEqual([{ level: "information", text: "The right side deletes this file, so it has no working copy." }]);
      expect(vscodeMock.shownDocuments).toEqual([]);
    });

    it("reports a working file that cannot be opened instead of rejecting", async () => {
      const uri = workingCopy("a\n");
      vscodeMock.openFileDocument = () => {
        throw new Error("file is binary");
      };

      await pressF4({ workingCopy: uri }, 0);

      await vi.waitFor(() => expect(vscodeMock.messages).toHaveLength(1));
      expect(vscodeMock.messages).toEqual([{ level: "error", text: "jw-differ could not open the working copy. file is binary" }]);
      expect(logged[0]).toContain("file is binary");
    });

    it("ignores a request without a valid line", async () => {
      const uri = workingCopy("a\n");
      await pressF4({ workingCopy: uri }, -1);
      for (const line of [1.5, "2", undefined]) {
        post({ type: "openWorkingCopy", line });
      }
      await settle();

      expect(vscodeMock.shownDocuments).toEqual([]);
      expect(vscodeMock.messages).toEqual([]);
    });
  });

  describe("copying the path of a right-side line from its number's context menu", () => {
    const FILE = vscode.Uri.file("/home/ada/project/src/app.ts");
    const RIGHT_SIDE = { ...request().result, text: "a\nb\nc\n" };

    beforeEach(() => void (vscodeMock.clipboardText = "kept"));

    /** What VS Code passes to the menu item of line `lineNumber` of the shown page. */
    function menuTarget(lineNumber: unknown, page: unknown = shownPage()): Record<string, unknown> {
      return { webview: "jwDiffer.twoWayDiff", webviewSection: "resultLineNumber", page, lineNumber, preventDefaultContextMenuItems: true };
    }

    async function opened(changes: Partial<TwoWayDiffRequest> = { result: RIGHT_SIDE, workingCopy: FILE }): Promise<TwoWayDiffPanels> {
      const diffPanels = panels(highlighter(() => Promise.resolve(BLUE)));
      await diffPanels.open(request(changes));
      return diffPanels;
    }

    it("copies the absolute path in the checkout and the line number the pane shows", async () => {
      const diffPanels = await opened();

      await diffPanels.copyLinePath(menuTarget(3));

      expect(vscodeMock.clipboardText).toBe(`${FILE.fsPath}:3`);
      expect(vscodeMock.messages).toEqual([]);
    });

    it("copies the numbers of the first line and of the empty line after the last line break, which the pane shows too", async () => {
      const diffPanels = await opened();

      const copied: string[] = [];
      for (const lineNumber of [1, 4]) {
        await diffPanels.copyLinePath(menuTarget(lineNumber));
        copied.push(vscodeMock.clipboardText);
      }

      expect(copied).toEqual([`${FILE.fsPath}:1`, `${FILE.fsPath}:4`]);
    });

    it("still copies from a page a color theme change redrew under the open menu", async () => {
      const diffPanels = await opened();
      const target = menuTarget(2);

      changeColorThemeKind(ColorThemeKind.Light);
      await settle();
      await diffPanels.copyLinePath(target);

      expect(vscodeMock.clipboardText).toBe(`${FILE.fsPath}:2`);
    });

    it("copies nothing and explains why once the tab shows another comparison", async () => {
      const diffPanels = await opened();
      const target = menuTarget(2);
      await diffPanels.open(request({ result: RIGHT_SIDE, workingCopy: vscode.Uri.file("/home/ada/project/src/other.ts") }));

      await diffPanels.copyLinePath(target);

      expect(vscodeMock.clipboardText).toBe("kept");
      expect(vscodeMock.messages).toEqual([{ level: "information", text: DIFF_PAGE_CHANGED_MESSAGE }]);
    });

    it("copies nothing and explains why when the right side deletes the file", async () => {
      const diffPanels = await opened({ result: { ...RIGHT_SIDE, text: "", path: "" } });

      await diffPanels.copyLinePath(menuTarget(1));

      expect(vscodeMock.clipboardText).toBe("kept");
      expect(vscodeMock.messages).toEqual([{ level: "information", text: "The right side deletes this file, so its lines have no path to copy." }]);
    });

    it.each([
      ["a line before the first", 0],
      ["a line after the last", 5],
      ["a fractional line", 1.5],
      ["a line that is no number", "2"],
    ])("ignores %s", async (_name, lineNumber) => {
      const diffPanels = await opened();

      await diffPanels.copyLinePath(menuTarget(lineNumber));

      expect(vscodeMock.clipboardText).toBe("kept");
      expect(vscodeMock.messages).toEqual([]);
    });

    it.each([
      ["no target, as from a key binding", undefined],
      ["another webview section", { webviewSection: "changedFile", page: 1, lineNumber: 2 }],
      ["a page that is no number", { webviewSection: "resultLineNumber", page: "1", lineNumber: 2 }],
      ["a resource URI, as other menus pass", FILE],
    ])("ignores %s", async (_name, target) => {
      const diffPanels = await opened();

      await diffPanels.copyLinePath(target);

      expect(vscodeMock.clipboardText).toBe("kept");
      expect(vscodeMock.messages).toEqual([]);
    });
  });
});
