import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TOKENIZED_TEXT_LENGTH, unstyledText } from "../highlight/textMateHighlighter";
import { HIGHLIGHT_TIMEOUT_MS, HighlightFailures, TOKENIZE_TIME_BUDGET_MS, highlightForView, type ViewHighlights } from "../host/vscode/viewHighlighting";
import { ControlledHighlighter, coloured, type ControlledRun } from "./controlledHighlighter";

describe("highlightForView", () => {
  let highlighter: ControlledHighlighter;
  let runs: readonly ControlledRun[];
  let logged: string[];
  let failures: HighlightFailures;
  let highlighting: AbortController;

  const log = (message: string): void => void logged.push(message);

  beforeEach(() => {
    vi.useFakeTimers();
    highlighter = new ControlledHighlighter();
    runs = highlighter.runs;
    logged = [];
    failures = new HighlightFailures(log);
    highlighting = new AbortController();
  });

  afterEach(() => vi.useRealTimers());

  /** Starts highlighting; `shown` is set once the view may show. */
  async function start(texts: readonly string[], languageId: string | Promise<string> = "cpp"): Promise<{ shown: ViewHighlights | null }> {
    const view: { shown: ViewHighlights | null } = { shown: null };
    void highlightForView({ texts, languageId, highlighter, signal: highlighting.signal, title: "Title", log, failures }).then(
      (highlights) => (view.shown = highlights),
    );
    await vi.advanceTimersByTimeAsync(0);
    return view;
  }

  it("answers at once when everything is highlighted, leaving no timer behind", async () => {
    const view = await start(["a", "b"]);

    runs.forEach((run) => run.startTokenizing());
    runs.forEach((run) => run.finish());
    await vi.advanceTimersByTimeAsync(0);

    expect(view.shown).toEqual({ highlights: [coloured("a"), coloured("b")], rest: null });
    expect(vi.getTimerCount()).toBe(0);
    expect(logged).toEqual([]);
  });

  it("shows what is ready when the budget is spent, then finishes the rest in the background", async () => {
    const view = await start(["a", "b\nc\nd"]);
    runs.forEach((run) => run.startTokenizing(1));
    runs[0].finish();

    await vi.advanceTimersByTimeAsync(TOKENIZE_TIME_BUDGET_MS - 1);
    expect(view.shown).toBeNull();
    await vi.advanceTimersByTimeAsync(1);

    expect(view.shown?.highlights).toEqual([coloured("a"), coloured("b\nc\nd", 1)]);
    expect(runs[1].signal?.aborted).toBe(false);
    expect(logged).toEqual([`Syntax highlighting (cpp): 2 of 4 lines shown plain after ${TOKENIZE_TIME_BUDGET_MS} ms; highlighting them in the background.`]);

    await vi.advanceTimersByTimeAsync(500);
    runs[1].finish();

    expect(await view.shown?.rest).toEqual([coloured("a"), coloured("b\nc\nd")]);
    expect(logged.slice(1)).toEqual([`Syntax highlighting (cpp): background highlighting of 2 lines completed after ${TOKENIZE_TIME_BUDGET_MS + 500} ms.`]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not count loading the grammar against the budget", async () => {
    const loadMs = HIGHLIGHT_TIMEOUT_MS - TOKENIZE_TIME_BUDGET_MS - 100;
    const view = await start(["a\nb"]);

    await vi.advanceTimersByTimeAsync(loadMs);
    runs[0].startTokenizing(1);
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIME_BUDGET_MS - 1);
    expect(view.shown).toBeNull();

    await vi.advanceTimersByTimeAsync(1);
    expect(view.shown?.highlights).toEqual([coloured("a\nb", 1)]);
  });

  it("shows plain text when loading takes too long, and colours it once the grammar is there", async () => {
    const view = await start(["a\nb"]);

    await vi.advanceTimersByTimeAsync(HIGHLIGHT_TIMEOUT_MS);

    expect(view.shown?.highlights).toEqual([unstyledText("a\nb")]);
    expect(logged).toEqual([`Syntax highlighting (cpp): 2 of 2 lines shown plain after ${HIGHLIGHT_TIMEOUT_MS} ms; highlighting them in the background.`]);

    runs[0].startTokenizing();
    runs[0].finish();

    expect(await view.shown?.rest).toEqual([coloured("a\nb")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cuts the budget short at the timeout when loading used up most of it", async () => {
    const view = await start(["a\nb"]);

    await vi.advanceTimersByTimeAsync(HIGHLIGHT_TIMEOUT_MS - 1);
    runs[0].startTokenizing(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(view.shown?.highlights).toEqual([coloured("a\nb", 1)]);
  });

  it("waits no longer than the timeout for the language", async () => {
    const view = await start(["a"], new Promise(() => undefined));

    await vi.advanceTimersByTimeAsync(HIGHLIGHT_TIMEOUT_MS);

    expect(view.shown?.highlights).toEqual([unstyledText("a")]);
    expect(logged[0]).toContain("(unknown language)");
  });

  it("shows plain text, logs and stops the other text when highlighting fails", async () => {
    const view = await start(["a", "b"]);

    runs[0].fail("no grammar");
    await vi.advanceTimersByTimeAsync(0);

    expect(view.shown?.highlights).toEqual([unstyledText("a"), unstyledText("b")]);
    expect(view.shown?.rest).not.toBeNull();
    expect(await view.shown?.rest).toBeNull();
    expect(logged).toEqual(["Syntax highlighting failed for Title; showing plain text. no grammar"]);
    expect(runs[1].signal?.aborted).toBe(true);
    expect(highlighting.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a failure in the background, stops the other text and has no rest to show", async () => {
    const view = await start(["a\nb", "c"]);
    runs[0].startTokenizing(1);
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIME_BUDGET_MS);

    runs[1].finish();
    runs[0].fail("engine broke");

    expect(await view.shown?.rest).toBeNull();
    expect(runs[1].signal?.aborted).toBe(true);
    expect(highlighting.signal.aborted).toBe(false);
    expect(logged.slice(1)).toEqual([
      `Syntax highlighting (cpp): background highlighting of 2 lines failed after ${TOKENIZE_TIME_BUDGET_MS} ms, so the view stays as it is. engine broke`,
    ]);
  });

  it("logs each reason for failing once, however often texts are highlighted again", async () => {
    await start(["a"]);
    runs[0].fail("no grammar");
    await start(["b\nc"]);
    runs[1].startTokenizing(1);
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIME_BUDGET_MS);
    runs[1].fail("no grammar");
    await start(["d"]);
    runs[2].fail("engine broke");
    await vi.advanceTimersByTimeAsync(0);

    expect(logged.filter((message) => message.includes("no grammar"))).toHaveLength(1);
    expect(logged.filter((message) => message.includes("engine broke"))).toHaveLength(1);
  });

  it("answers at once when called off while the view still waits, without logging", async () => {
    const view = await start(["a"]);

    highlighting.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(await view.shown?.rest).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(logged).toEqual([]);
  });

  it.each(["finish", "fail"] as const)("has no rest to show and logs nothing more when called off in the background (%s)", async (end) => {
    const view = await start(["a\nb"]);
    runs[0].startTokenizing(1);
    await vi.advanceTimersByTimeAsync(TOKENIZE_TIME_BUDGET_MS);

    highlighting.abort();
    runs[0][end]("too late");

    expect(await view.shown?.rest).toBeNull();
    expect(logged).toHaveLength(1);
  });

  it("logs a text skipped for its size", async () => {
    const long = `a\n${"x".repeat(MAX_TOKENIZED_TEXT_LENGTH)}`;

    await start(["a", long]);

    expect(logged).toEqual([`Syntax highlighting (cpp): skipped a text of 2 lines, over the limit of ${MAX_TOKENIZED_TEXT_LENGTH} characters.`]);
  });
});
