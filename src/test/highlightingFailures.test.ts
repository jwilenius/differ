import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { MergeViewPanel } from "../host/vscode/mergeViewPanel";
import { BUILD_TIMEOUT_MS, SyntaxHighlighting } from "../host/vscode/syntaxHighlighting";
import { TwoWayDiffPanels, type DiffSide } from "../host/vscode/twoWayDiffPanel";
import type { TextHighlighter } from "../host/vscode/viewHighlighting";
import { createConflictRepository, divergeFile, mergeFeature } from "./gitConflictFixture";
import { resetVscodeMock, vscodeMock, type FakeWebview } from "./vscodeMock";

const WASM_PATH = path.join(__dirname, "..", "..", "node_modules", "vscode-oniguruma", "release", "onig.wasm");
const MEDIA = path.join(__dirname, "..", "..", "media");
const LANGUAGE = "broken";
const THEME = "Hung";
const FILE = "f.broken";
/** A theme that hangs fails however long it is waited for, so the wait is kept short. */
const HUNG_THEME_TIMEOUT_MS = 50;
/** Twice the production limit: it only stops a stalled test, and a busy machine must not trip it. */
const TEST_BUILD_TIMEOUT_MS = 2 * BUILD_TIMEOUT_MS;
/** Far more runs than one view needs: a view that keeps highlighting anew stops here, so its test fails instead of hanging. */
const RUN_LIMIT = 30;

/** Passes every text on to the real highlighter and counts them. */
class CountingHighlighter implements TextHighlighter {
  runs = 0;

  constructor(private readonly highlighting: SyntaxHighlighting) {}

  highlight(...args: Parameters<TextHighlighter["highlight"]>): ReturnType<TextHighlighter["highlight"]> {
    this.runs += 1;
    return this.runs > RUN_LIMIT ? new Promise(() => undefined) : this.highlighting.highlight(...args);
  }
}

describe("a view whose highlighting fails", () => {
  let extension: string;
  let repo: string;
  let hungTheme: string;
  let highlighting: SyntaxHighlighting;
  let highlighter: CountingHighlighter;
  let logged: string[];

  const log = (message: string): void => void logged.push(message);

  beforeEach(() => {
    resetVscodeMock();
    vscodeMock.languageIds.set(".broken", LANGUAGE);
    extension = fs.mkdtempSync(path.join(os.tmpdir(), "jw-differ-broken-"));
    // Reading a FIFO without a writer blocks until one opens it.
    hungTheme = path.join(extension, "hung.json");
    execFileSync("mkfifo", [hungTheme]);
    vscodeMock.extensions = [{
      id: "test.broken",
      extensionPath: extension,
      packageJSON: {
        contributes: {
          grammars: [{ language: LANGUAGE, scopeName: "source.broken", path: "./grammar.json" }],
          themes: [{ id: THEME, uiTheme: "vs-dark", path: "./hung.json" }],
        },
      },
    }];
    repo = createConflictRepository();
    logged = [];
  });

  afterEach(() => {
    vscodeMock.webviewPanels.forEach((panel) => panel.dispose());
    highlighting.dispose();
    // Unblocks a pending read, so it holds no thread-pool worker.
    fs.writeFileSync(hungTheme, "{}", { flag: "r+" });
    fs.rmSync(extension, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function useGrammar(content: string, buildTimeoutMs = TEST_BUILD_TIMEOUT_MS): void {
    fs.writeFileSync(path.join(extension, "grammar.json"), content);
    highlighting = new SyntaxHighlighting(WASM_PATH, path.join(MEDIA, "themes"), path.join(MEDIA, "grammars"), log, buildTimeoutMs);
    highlighter = new CountingHighlighter(highlighting);
  }

  async function openMerge(): Promise<FakeWebview> {
    divergeFile(repo, FILE, { base: "shared\nbase\n", trunk: "shared\nleft\n", feature: "shared\nright\n" });
    mergeFeature(repo);
    const document = { uri: vscode.Uri.file(path.join(repo, FILE)), languageId: LANGUAGE, eol: vscode.EndOfLine.LF } as unknown as vscode.TextDocument;
    await MergeViewPanel.create({ document, mediaRoot: vscode.Uri.file(MEDIA), highlighter, log, onDispose: () => undefined });
    return vscodeMock.webviewPanels[0].webview;
  }

  async function openDiff(): Promise<FakeWebview> {
    const uri = vscode.Uri.from({ scheme: "jw-differ-history", path: `/${FILE}` });
    const side = (text: string): DiffSide => ({ uri, text, label: "side", path: FILE });
    const panels = new TwoWayDiffPanels({ mediaRoot: vscode.Uri.file(MEDIA), highlighter, log });
    await panels.open({
      title: FILE,
      base: side("shared\nbase\n"),
      result: side("shared\nright\n"),
      languageUri: uri,
      openNative: () => Promise.resolve(),
      release: () => undefined,
    });
    return vscodeMock.webviewPanels[0].webview;
  }

  const grammarMatching = (match: string): string => JSON.stringify({ scopeName: "source.broken", patterns: [{ name: "keyword", match }] });
  const FAILURES: [string, () => void, string][] = [
    ["the grammar file does not load", () => useGrammar("{ not a grammar"), "grammar"],
    ["tokenizing fails on a pattern of the grammar", () => useGrammar(grammarMatching("(unclosed")), "highlighting failed"],
    [
      "the colour theme does not load",
      () => {
        useGrammar(grammarMatching("shared"), HUNG_THEME_TIMEOUT_MS);
        vscodeMock.configuration.set("workbench.colorTheme", THEME);
      },
      "timed out",
    ],
  ];

  it.each(FAILURES)("shows the merge once, plain, and logs once when %s", async (_label, breakHighlighting, reason) => {
    breakHighlighting();

    const webview = await openMerge();

    expect(webview.htmlWrites).toBe(1);
    expect(webview.html).toContain("shared");
    expect(webview.html).not.toMatch(/\.tk-\w+-\d+\{[^}]*color:/);
    expect(highlighter.runs).toBe(3);
    expect(logged).toEqual([expect.stringContaining(reason)]);
  });

  it("colours every pane of the merge with the next redraw once the grammar file loads", async () => {
    useGrammar("{ not a grammar");
    const webview = await openMerge();
    fs.writeFileSync(path.join(extension, "grammar.json"), grammarMatching("shared"));

    webview.fireDidReceiveMessage({ type: "acceptSide", side: "left", page: 1 });
    await vi.waitFor(() => expect(webview.htmlWrites).toBe(2));

    const colouredPanes = [...webview.html.matchAll(/\.tk-(\w+)-\d+\{[^}]*color:/g)].map((match) => match[1]);
    expect(new Set(colouredPanes)).toEqual(new Set(["left", "result", "right"]));
    expect(logged).toEqual([expect.stringContaining("grammar")]);
  });

  it.each(FAILURES)("shows the diff once, plain, and logs once when %s", async (_label, breakHighlighting, reason) => {
    breakHighlighting();

    const webview = await openDiff();

    expect(webview.htmlWrites).toBe(1);
    expect(webview.html).toContain("shared");
    expect(webview.html).not.toMatch(/\.tk-\w+-\d+\{[^}]*color:/);
    expect(highlighter.runs).toBe(2);
    expect(logged).toEqual([expect.stringContaining(reason)]);
  });
});
