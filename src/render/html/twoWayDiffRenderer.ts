import type { WordSpan } from "../../core/types";
import type { HighlightedText } from "../../model/syntaxTokens";
import type { DiffBlockKind, LineRange, TwoWayDiff } from "../../model/twoWayDiff";
import { recolorPane, renderLineCode, renderTokenStyles, type PaneCode, type PaneRecolor } from "./codeMarkup";
import { escapeHtml, renderOverviewRuler, type WebviewAssets } from "./webviewMarkup";

export interface TwoWayDiffInput {
  readonly diff: TwoWayDiff;
  readonly baseText: string;
  readonly resultText: string;
  readonly baseHighlight: HighlightedText;
  readonly resultHighlight: HighlightedText;
}

export interface TwoWayDiffRenderContext {
  readonly assets: WebviewAssets;
  /** `diffGeometry.js`, which the client script needs loaded first. */
  readonly geometryScriptUri: string;
  /** `overviewRuler.js`, which the client script needs loaded first. */
  readonly overviewRulerScriptUri: string;
  /** `codeCells.js`, which the client script needs loaded first. */
  readonly codeCellsScriptUri: string;
  /** `tooltip.js`, which draws the `data-tooltip` tooltips in the page. */
  readonly tooltipScriptUri: string;
  /** `tooltip.css`, which styles those tooltips. */
  readonly tooltipStyleUri: string;
  readonly nonce: string;
  readonly cspSource: string;
  readonly baseLabel: string;
  readonly resultLabel: string;
  readonly basePath: string;
  readonly resultPath: string;
  readonly title: string;
  /** Numbers the page among those the panel showed; the client stamps it on every message it sends. */
  readonly page: number;
  /** The comparison's neighbouring files; absent when the diff has no file list, so F7 stops at either end. */
  readonly fileList?: FileListNeighbours;
  /** Defaults to the first change. */
  readonly startAt?: StartChange;
}

/** Published as JSON in `#diff[data-files]`: whether F7 past either end of the diff can open another file. */
export interface FileListNeighbours {
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
}

/** Which change a newly shown diff scrolls to: the last one when reached by stepping back from the next file. */
export type StartChange = "first" | "last";

/** Published as JSON in `#diff[data-diff]`; ranges are `[start, end)` line pairs. */
export interface TwoWayDiffClientData {
  readonly blocks: readonly {
    readonly kind: DiffBlockKind;
    readonly base: readonly [number, number];
    readonly result: readonly [number, number];
  }[];
  readonly baseLineCount: number;
  readonly resultLineCount: number;
}

type PaneSide = "base" | "result";

interface PaneInput extends PaneCode {
  readonly side: PaneSide;
  /** The difference a line belongs to, or undefined for an unchanged line. */
  readonly lineDifferences: ReadonlyMap<number, LineDifference>;
  readonly differenceCount: number;
  /** Empty ranges by the line they precede; the line count stands for "after the last line". */
  readonly gaps: ReadonlyMap<number, DiffBlockKind>;
}

/** A changed line's block: its kind and 1-based number, as the status counts differences. */
interface LineDifference {
  readonly kind: DiffBlockKind;
  readonly number: number;
}

const NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{16,}$/;
const LINE_SEPARATOR = "\n";
const SIDE_NAMES: Readonly<Record<PaneSide, string>> = { base: "Left side", result: "Right side" };

/**
 * Renders IntelliJ's side-by-side diff: base text and gutter, a connector
 * strip, then result gutter and text. Each pane keeps only its own lines; the
 * client script draws the ribbons and keeps the panes scrolled together.
 *
 * Client contract: `#diff[data-diff]` holds {@link TwoWayDiffClientData};
 * `#diff[data-page]` the page's number, which every message carries back;
 * scrollers `#scroll-base` / `#scroll-result` contain one `.line` per text line
 * (all the same height); `svg#connectors` sits in `.strip`; buttons `#prev`,
 * `#next`, `#open-native`; `#diff[data-start-at]` is a {@link StartChange},
 * `#diff[data-files]` the optional {@link FileListNeighbours}; a
 * `{ type: "noAdjacentFile", page, direction }` message says a step that way
 * found no file to open, `direction` being `next` or `previous`, and
 * `{ type: "fileStepEnded", page, direction }` that one ended otherwise with
 * the page still shown; `#file-step`
 * is the live region showing the file-step hint. Each pane's `.lines` ends with
 * `#current-base` / `#current-result`, the hidden marker the client places over
 * the change navigated to. `style#base-styles` / `style#result-styles` hold the
 * panes' token styles; a `RecolorUpdate` message replaces them along with the
 * markup of the lines whose colours were still missing. `#overview`, after the result pane, is the overview ruler
 * the client draws the changes on. While there are differences, `#current-number` in the
 * status `#status` holds that change's 1-based number, which the client keeps up
 * to date along with the status's tooltip. The `#wrap-lines` checkbox, rendered
 * clear, wraps long lines in both panes; the client keeps the choice in the
 * webview state. A right-click on a `.num` of the result pane gives it, from its
 * `data-number`, the `data-vscode-context` of the menu item copying its path.
 */
export class HtmlTwoWayDiffRenderer {
  render(input: TwoWayDiffInput, context: TwoWayDiffRenderContext): string {
    if (!NONCE_PATTERN.test(context.nonce)) {
      throw new Error("Diff renderer needs a base64-style nonce of at least 16 characters");
    }
    const { assets, nonce } = context;
    const { diff } = input;
    const csp = [
      "default-src 'none'",
      `style-src ${context.cspSource} 'nonce-${nonce}'`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    const basePane = createPane("base", input.baseText, input.baseHighlight, diff);
    const resultPane = createPane("result", input.resultText, input.resultHighlight, diff);

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<link href="${escapeHtml(assets.styleUri)}" rel="stylesheet">
<link href="${escapeHtml(context.tooltipStyleUri)}" rel="stylesheet">
<style nonce="${nonce}" id="base-styles">${renderTokenStyles(input.baseHighlight.styles, "base")}</style>
<style nonce="${nonce}" id="result-styles">${renderTokenStyles(input.resultHighlight.styles, "result")}</style>
<title>${escapeHtml(context.title)}</title>
</head>
<body>
${renderToolbar(diff, context.startAt ?? "first")}
<main class="diff" id="diff" data-page="${context.page}" data-diff="${escapeHtml(JSON.stringify(clientData(diff)))}"${renderNavigationData(context)}>
${renderHeader("base", context.baseLabel, context.basePath)}
<div class="strip-header"></div>
${renderHeader("result", context.resultLabel, context.resultPath)}
<div class="strip-header"></div>
${renderPane(basePane)}
<div class="strip"><svg id="connectors" aria-hidden="true"></svg></div>
${renderPane(resultPane)}
${renderOverviewRuler()}
</main>
<div id="file-step" class="file-step" role="status" aria-live="polite"></div>
<script nonce="${nonce}" src="${escapeHtml(context.geometryScriptUri)}"></script>
<script nonce="${nonce}" src="${escapeHtml(context.overviewRulerScriptUri)}"></script>
<script nonce="${nonce}" src="${escapeHtml(context.codeCellsScriptUri)}"></script>
<script nonce="${nonce}" src="${escapeHtml(context.tooltipScriptUri)}"></script>
<script nonce="${nonce}" src="${escapeHtml(assets.scriptUri)}"></script>
</body>
</html>`;
  }
}

/** What changes on the page drawn from `input` once its sides are highlighted in full. */
export function recolorDiff(input: TwoWayDiffInput, baseHighlight: HighlightedText, resultHighlight: HighlightedText): PaneRecolor[] {
  return [
    recolorPane("base", createPane("base", input.baseText, input.baseHighlight, input.diff), baseHighlight),
    recolorPane("result", createPane("result", input.resultText, input.resultHighlight, input.diff), resultHighlight),
  ];
}

function clientData(diff: TwoWayDiff): TwoWayDiffClientData {
  return {
    blocks: diff.blocks.map((block) => ({
      kind: block.kind,
      base: [block.base.start, block.base.end] as const,
      result: [block.result.start, block.result.end] as const,
    })),
    baseLineCount: diff.baseLineCount,
    resultLineCount: diff.resultLineCount,
  };
}

function renderNavigationData(context: TwoWayDiffRenderContext): string {
  const startAt = ` data-start-at="${context.startAt ?? "first"}"`;
  const neighbours = context.fileList;
  const fileList = neighbours === undefined
    ? ""
    : ` data-files="${escapeHtml(JSON.stringify({ hasPrevious: neighbours.hasPrevious, hasNext: neighbours.hasNext }))}"`;
  return `${startAt}${fileList}`;
}

function renderToolbar(diff: TwoWayDiff, startAt: StartChange): string {
  return `<header class="toolbar">
  <span class="nav">
    <button id="prev" class="tool" data-tooltip="Previous Difference (Shift+F7)" aria-label="Previous difference">↑</button>
    <button id="next" class="tool" data-tooltip="Next Difference (F7)" aria-label="Next difference">↓</button>
  </span>
  <label class="wrap-toggle" data-tooltip="Wrap long lines to the pane width on both sides, keeping the sides aligned"><input type="checkbox" id="wrap-lines"> Wrap lines</label>
  <span id="status" class="status" role="status" aria-live="polite" data-tooltip="${describeStatus(diff.blocks.length, startAt)}">${renderStatus(diff.blocks.length, startAt)}</span>
  <button id="open-native" class="tool text" data-tooltip="Show this comparison in VS Code's built-in diff editor">Open in VS Code diff</button>
</header>`;
}

/** "No differences", or "1 / 7 differences" numbering the change the client marks on opening. */
function renderStatus(count: number, startAt: StartChange): string {
  if (count === 0) {
    return "No differences";
  }
  const current = startAt === "last" ? count : 1;
  return `<span id="current-number">${current}</span> / ${count} difference${count === 1 ? "" : "s"}`;
}

/** The status's tooltip; `diff.js` words it alike once it moves the number. */
function describeStatus(count: number, startAt: StartChange): string {
  if (count === 0) {
    return "The two sides have no line differences";
  }
  const current = startAt === "last" ? count : 1;
  return `Difference ${current} of ${count} is marked; F7 / Shift+F7 or ↓/↑ go to the next / previous`;
}

/** The tooltip names the side and shows the full path, which the header may cut short. */
function renderHeader(side: PaneSide, label: string, filePath: string): string {
  const title = `${SIDE_NAMES[side]}: ${label}\n${filePath}`;
  return `<div class="pane-header pane-${side}" data-tooltip="${escapeHtml(title)}"><b>${escapeHtml(label)}</b><span class="path">${escapeHtml(filePath)}</span></div>`;
}

function createPane(side: PaneSide, text: string, highlight: HighlightedText, diff: TwoWayDiff): PaneInput {
  const lineDifferences = new Map<number, LineDifference>();
  const gaps = new Map<number, DiffBlockKind>();
  const words = new Map<number, readonly WordSpan[]>();

  diff.blocks.forEach((block, index) => {
    const range: LineRange = block[side];
    if (range.start === range.end) {
      gaps.set(range.start, block.kind);
    }
    for (let line = range.start; line < range.end; line++) {
      lineDifferences.set(line, { kind: block.kind, number: index + 1 });
    }
    for (const entry of side === "base" ? block.baseWords : block.resultWords) {
      words.set(entry.line, entry.spans);
    }
  });

  return { side, lines: text.split(LINE_SEPARATOR), highlight, lineDifferences, differenceCount: diff.blocks.length, gaps, words };
}

function renderPane(pane: PaneInput): string {
  const lines = pane.lines.map((_, index) => renderLine(pane, index)).join("");
  const marker = `<div class="current-change" id="current-${pane.side}" hidden aria-hidden="true"></div>`;
  return `<div class="scroller pane-${pane.side}" id="scroll-${pane.side}"><div class="lines">${lines}${marker}</div></div>`;
}

/**
 * An empty range is drawn as a thin line on the top edge of the line it
 * precedes, or on the bottom edge of the last line when it follows all of them.
 */
function renderLine(pane: PaneInput, index: number): string {
  const difference = pane.lineDifferences.get(index);
  const kind = difference?.kind;
  const gapBefore = pane.gaps.get(index);
  const gapAfter = index === pane.lines.length - 1 ? pane.gaps.get(pane.lines.length) : undefined;
  const classes = [
    "line",
    kind ? `chg-${kind}` : "",
    gapBefore ? `gap-before gap-${gapBefore}` : "",
    gapAfter ? `gap-after gap-${gapAfter}` : "",
  ].filter(Boolean).join(" ");
  const code = renderLineCode(pane.side, pane, index);
  // diff.css draws the number, which keeps it out of the page text that VS Code's find widget searches.
  const number = `<span class="num" data-number="${index + 1}" data-tooltip="${describeLine(pane, index + 1, difference)}"></span>`;
  const content = pane.side === "base" ? `<span class="code">${code}</span>${number}` : `${number}<span class="code">${code}</span>`;

  return `<div class="${classes}">${content}</div>`;
}

/** A line number's tooltip: the line, the difference it is part of, and the right side's copy menu. */
function describeLine(pane: PaneInput, number: number, difference: LineDifference | undefined): string {
  const line = difference === undefined
    ? `Line ${number}`
    : `Line ${number}, in difference ${difference.number} of ${pane.differenceCount} (${difference.kind})`;
  return pane.side === "result" ? `${line}\nRight-click to copy its path` : line;
}
