import type { HighlightOptions, TokenizingProgress } from "../highlight/textMateHighlighter";
import type { TextHighlighter } from "../host/vscode/viewHighlighting";
import type { HighlightedText } from "../model/syntaxTokens";

export const RED = "#ff0000";

/** `text` with its first `colouredLines` lines in `color` and the rest plain. */
export function coloured(text: string, colouredLines = Number.POSITIVE_INFINITY, color = RED): HighlightedText {
  return {
    styles: [{ color: null, fontStyle: 0 }, { color, fontStyle: 0 }],
    lines: text.split("\n").map((line, index) => [{ length: line.length, styleIndex: index < colouredLines ? 1 : 0 }]),
  };
}

/** One `highlight` call, which the test moves on by hand. */
export interface ControlledRun {
  readonly text: string;
  readonly languageId: string;
  readonly signal: AbortSignal | undefined;
  /** The grammar has loaded and `tokenizedLines` lines are done. */
  startTokenizing(tokenizedLines?: number): void;
  finish(color?: string): void;
  fail(message: string): void;
}

/** Records each `highlight` call in `runs` and leaves it running; an abort does not end it, as a late answer may come anyway. */
export class ControlledHighlighter implements TextHighlighter {
  readonly runs: ControlledRun[] = [];

  highlight(text: string, languageId: string, options: HighlightOptions = {}): Promise<HighlightedText> {
    return new Promise((resolve, reject) => {
      this.runs.push({
        text,
        languageId,
        signal: options.signal,
        startTokenizing: (tokenizedLines = 0) => {
          const progress: TokenizingProgress = { tokenizedLines, snapshot: () => coloured(text, tokenizedLines) };
          options.onTokenizing?.(progress);
        },
        finish: (color) => resolve(coloured(text, Number.POSITIVE_INFINITY, color)),
        fail: (message) => reject(new Error(message)),
      });
    });
  }
}
