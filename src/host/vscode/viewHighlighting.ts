import { MAX_TOKENIZED_TEXT_LENGTH, unstyledText, type HighlightOptions, type TokenizingProgress } from "../../highlight/textMateHighlighter";
import type { HighlightedText } from "../../model/syntaxTokens";

/** How long a view waits for tokenizing, once a grammar has loaded, before it shows the lines still to come plain. */
export const TOKENIZE_TIME_BUDGET_MS = 2_000;
/** How long a view waits altogether, however slowly its theme or grammar loads. */
export const HIGHLIGHT_TIMEOUT_MS = 3_000;

/** Tokenizes text for one language; implemented by `SyntaxHighlighting`. */
export interface TextHighlighter {
  highlight(text: string, languageId: string, options?: HighlightOptions): Promise<HighlightedText>;
}

export interface ViewHighlightRequest {
  /** The texts the view shows together; they share its wait. */
  readonly texts: readonly string[];
  readonly languageId: string | Promise<string>;
  readonly highlighter: TextHighlighter;
  /** Aborted by the view to call the highlighting off; a failure never aborts it, so a view can tell the two apart. */
  readonly signal: AbortSignal;
  /** Names the view in the log when highlighting fails. */
  readonly title: string;
  readonly log: (message: string) => void;
  readonly failures: HighlightFailures;
}

export interface ViewHighlights {
  /** Each text as it can be shown now; lines highlighting did not reach yet are unstyled. */
  readonly highlights: readonly HighlightedText[];
  /**
   * The texts highlighted in full, once the rest is done in the background: null when highlighting failed, before the
   * view answered or since, or was called off. Never rejects. Null itself when `highlights` needs nothing more.
   */
  readonly rest: Promise<readonly HighlightedText[] | null> | null;
}

/**
 * Logs why highlighting one view failed, each reason once: a broken grammar or theme fails alike each time the view's
 * texts are highlighted again, as after an edit or for a redraw.
 */
export class HighlightFailures {
  private readonly reasons = new Set<string>();

  constructor(private readonly log: (message: string) => void) {}

  /** `consequence` says what failed and what the view shows instead. */
  report(consequence: string, error: unknown): void {
    const reason = messageOf(error);
    if (this.reasons.has(reason)) {
      return;
    }
    this.reasons.add(reason);
    this.log(`${consequence} ${reason}`);
  }
}

/** One text of a view and how far its highlighting got. */
interface TextRun {
  readonly text: string;
  progress: TokenizingProgress | null;
  complete: HighlightedText | null;
}

/**
 * Highlights what a view is about to show, for a bounded time: it answers once everything is highlighted, the
 * tokenizing budget is spent or the timeout has passed. Highlighting that is not done by then carries on in the
 * background. Texts that fail before that are shown plain.
 */
export async function highlightForView(request: ViewHighlightRequest): Promise<ViewHighlights> {
  const { texts, signal, title, log, failures } = request;
  const report = new HighlightingReport(texts, log, failures);
  const failure = new AbortController();
  const runs = texts.map((text): TextRun => ({ text, progress: null, complete: null }));
  const wait = new BoundedWait(signal);
  const everything = highlightAll(request, AbortSignal.any([signal, failure.signal]), runs, report, () => wait.startBudget());

  try {
    await Promise.race([everything, wait.isOver]);
  } catch (error) {
    if (!signal.aborted) {
      failures.report(`Syntax highlighting failed for ${title}; showing plain text.`, error);
      failure.abort();
    }
    return { highlights: texts.map(unstyledText), rest: Promise.resolve(null) };
  } finally {
    wait.end();
  }

  const highlights = runs.map(shownSoFar);
  if (signal.aborted) {
    return { highlights, rest: Promise.resolve(null) };
  }
  if (runs.every((run) => run.complete !== null)) {
    return { highlights, rest: null };
  }
  report.leftPlain(runs);
  return { highlights, rest: finishInBackground(everything, signal, failure, report) };
}

async function highlightAll(
  { languageId, highlighter }: ViewHighlightRequest,
  signal: AbortSignal,
  runs: readonly TextRun[],
  report: HighlightingReport,
  onTokenizing: () => void,
): Promise<readonly HighlightedText[]> {
  const language = await languageId;
  report.start(language);
  return Promise.all(
    runs.map(async (run) => {
      run.complete = await highlighter.highlight(run.text, language, {
        signal,
        onTokenizing: (progress) => {
          run.progress = progress;
          onTokenizing();
        },
      });
      return run.complete;
    }),
  );
}

/** Waits for `everything`, which `signal` calls off; when one text fails, `failure` stops the others. */
async function finishInBackground(
  everything: Promise<readonly HighlightedText[]>,
  signal: AbortSignal,
  failure: AbortController,
  report: HighlightingReport,
): Promise<readonly HighlightedText[] | null> {
  try {
    const complete = await everything;
    if (signal.aborted) {
      return null;
    }
    report.completed();
    return complete;
  } catch (error) {
    if (!signal.aborted) {
      report.failed(error);
      failure.abort();
    }
    return null;
  }
}

function shownSoFar(run: TextRun): HighlightedText {
  return run.complete ?? run.progress?.snapshot() ?? unstyledText(run.text);
}

/** The time a view waits for its highlighting: until the timeout, the budget once that started, or the abort. */
class BoundedWait {
  readonly isOver: Promise<void>;
  private expire: () => void = () => undefined;
  private readonly timeout: NodeJS.Timeout;
  private budget: NodeJS.Timeout | null = null;
  private hasEnded = false;

  constructor(private readonly signal: AbortSignal) {
    this.isOver = new Promise((resolve) => (this.expire = resolve));
    this.timeout = setTimeout(this.expire, HIGHLIGHT_TIMEOUT_MS);
    signal.addEventListener("abort", this.expire);
  }

  /** The texts share one budget: it runs from the first one that starts tokenizing. */
  startBudget(): void {
    if (this.budget === null && !this.hasEnded) {
      this.budget = setTimeout(this.expire, TOKENIZE_TIME_BUDGET_MS);
    }
  }

  end(): void {
    this.hasEnded = true;
    clearTimeout(this.timeout);
    if (this.budget !== null) {
      clearTimeout(this.budget);
    }
    this.signal.removeEventListener("abort", this.expire);
  }
}

/** Logs what one view's highlighting left plain and how it ended, as language, line counts and times only. */
class HighlightingReport {
  private readonly startedAt = performance.now();
  private language = "unknown language";
  private plainLines = 0;

  constructor(
    private readonly texts: readonly string[],
    private readonly log: (message: string) => void,
    private readonly failures: HighlightFailures,
  ) {}

  start(language: string): void {
    this.language = language;
    for (const text of this.texts.filter(isTooLong)) {
      this.write(`skipped a text of ${describeLines(lineCount(text))}, over the limit of ${MAX_TOKENIZED_TEXT_LENGTH} characters.`);
    }
  }

  leftPlain(runs: readonly TextRun[]): void {
    const unfinished = runs.filter((run) => run.complete === null);
    this.plainLines = sum(unfinished.map((run) => lineCount(run.text) - (run.progress?.tokenizedLines ?? 0)));
    const shownLines = sum(this.texts.map(lineCount));
    this.write(`${this.plainLines} of ${describeLines(shownLines)} shown plain after ${this.elapsedMs()} ms; highlighting them in the background.`);
  }

  completed(): void {
    this.write(`background highlighting of ${describeLines(this.plainLines)} completed after ${this.elapsedMs()} ms.`);
  }

  failed(error: unknown): void {
    const work = `background highlighting of ${describeLines(this.plainLines)}`;
    this.failures.report(this.entry(`${work} failed after ${this.elapsedMs()} ms, so the view stays as it is.`), error);
  }

  private elapsedMs(): number {
    return Math.round(performance.now() - this.startedAt);
  }

  private write(message: string): void {
    this.log(this.entry(message));
  }

  private entry(message: string): string {
    return `Syntax highlighting (${this.language}): ${message}`;
  }
}

function isTooLong(text: string): boolean {
  return text.length > MAX_TOKENIZED_TEXT_LENGTH;
}

function lineCount(text: string): number {
  return text.split("\n").length;
}

function describeLines(count: number): string {
  return `${count} line${count === 1 ? "" : "s"}`;
}

function sum(counts: readonly number[]): number {
  return counts.reduce((total, count) => total + count, 0);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
