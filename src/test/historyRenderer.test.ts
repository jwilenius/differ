import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { HISTORY_PAGE_SIZE, HtmlHistoryRenderer } from "../render/html/historyRenderer";
import type { HistoryPublicState, HistoryRenderContext, HistoryUpdate } from "../render/html/historyRenderer";
import type { ComparisonFile, ComparisonResult, HistoryCommit, HistoryData, HistoryState, ReadyResult } from "../model/historyTypes";
import { STAGED_CHANGES_ID, UNSTAGED_CHANGES_ID } from "../model/historyWorkingChanges";
import type { WorkingChangeId, WorkingChangeSummary } from "../model/historyWorkingChanges";

const NONCE = "abcdefghijklmnopqrstuvwxyz012345";

function oid(index: number): string {
  return index.toString(16).padStart(40, "0");
}

const ROOT = oid(1);
const MIDDLE = oid(2);
const SIDE = oid(3);
const MERGE = oid(4);
const SNAPSHOT_ID = "6f1c2a7e-1111-4222-8333-944455556666";

function commit(id: string, subject: string, parents: readonly string[]): HistoryCommit {
  return { oid: id, parents, author: "Ada", authoredDate: "2026-03-04T05:06:07+02:00", subject };
}

const history: HistoryData = {
  commits: [
    commit(MERGE, "Merge side", [MIDDLE, SIDE]),
    commit(SIDE, "Side work", [ROOT]),
    commit(MIDDLE, "Middle work", [ROOT]),
    commit(ROOT, "Initial", []),
  ],
  refs: [
    { kind: "localBranch", name: "main", oid: MERGE },
    { kind: "tag", name: "v1", oid: ROOT },
  ],
  head: null,
  isTruncated: false,
};

function makeState(overrides: Partial<HistoryState> = {}): HistoryState {
  return {
    revision: 3,
    history,
    workingChanges: null,
    selectedOids: [],
    base: { kind: "automatic" },
    mainlines: [],
    comparison: null,
    operations: { isLoading: false, isResolvingBase: false, isComparing: false },
    error: null,
    ...overrides,
  };
}

function makeContext(overrides: Partial<HistoryRenderContext> = {}): HistoryRenderContext {
  return {
    assets: { styleUri: "res://history.css", scriptUri: "res://history.js", cspSource: "res:" },
    fuzzyMatchScriptUri: "res://fuzzyMatch.js",
    branchFilterScriptUri: "res://branchFilter.js",
    tooltipScriptUri: "res://tooltip.js",
    tooltipStyleUri: "res://tooltip.css",
    nonce: NONCE,
    repositories: [{ id: "repo-1", name: "differ", path: "/work/differ" }],
    activeRepositoryId: "repo-1",
    presentation: { search: "", branchChoice: null, branch: null, focusedOid: null, rowLimit: HISTORY_PAGE_SIZE },
    visibleOids: history.commits.map((entry) => entry.oid),
    visibleWorkingIds: [],
    hiddenSelectedCount: 0,
    wireRevision: 7,
    openedFile: null,
    selectBranch: { isEnabled: true, title: "Select every commit on feature that is not on main" },
    highlightMode: "off",
    ...overrides,
  };
}

function ready(files: readonly ComparisonFile[]): ReadyResult {
  return { kind: "ready", snapshotId: SNAPSHOT_ID, base: { kind: "commit", oid: ROOT, subject: "Initial" }, orderedOids: [MIDDLE], files, isIncomplete: false };
}

function render(state: Partial<HistoryState> = {}, context: Partial<HistoryRenderContext> = {}): string {
  return new HtmlHistoryRenderer().render(makeState(state), makeContext(context)).html;
}

function decodeAttribute(value: string): string {
  return value.replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function publicState(html: string): HistoryPublicState {
  const match = /<body data-history="([^"]*)">/.exec(html);
  if (!match) {
    throw new Error("no data-history attribute");
  }
  return JSON.parse(decodeAttribute(match[1]!)) as HistoryPublicState;
}

/** The whole `<tr>` of a commit row. */
function rowHtml(html: string, id: string): string {
  const start = html.indexOf(rowFor(html, id));
  return html.slice(start, html.indexOf("</tr>", start) + "</tr>".length);
}

function rowFor(html: string, id: string): string {
  const match = new RegExp(`<tr [^>]*data-oid="${id}"[^>]*>`).exec(html);
  if (!match) {
    throw new Error(`no row ${id}`);
  }
  return match[0];
}

describe("HtmlHistoryRenderer", () => {
  it("distinguishes selected rows from the focused row", () => {
    const html = render({ selectedOids: [MIDDLE, SIDE] }, {
      presentation: { search: "", branchChoice: null, branch: null, focusedOid: ROOT, rowLimit: HISTORY_PAGE_SIZE },
    });

    expect(rowFor(html, MIDDLE)).toContain('aria-selected="true"');
    expect(rowFor(html, MIDDLE)).toContain("is-selected");
    expect(rowFor(html, MIDDLE)).not.toContain("is-focused");
    expect(rowFor(html, ROOT)).toContain('aria-selected="false"');
    expect(rowFor(html, ROOT)).toContain("is-focused");
    expect(rowFor(html, ROOT)).toContain('tabindex="0"');
    expect(rowFor(html, MIDDLE)).toContain('tabindex="-1"');
    expect(html).toContain("2 selected");
    expect(html).toContain('id="history-details"');
    expect(html).toContain(`<code>${ROOT}</code>`);
  });

  it("publishes the full selection and wire revision", () => {
    const html = render({ selectedOids: [SIDE, ROOT] }, { visibleOids: [MERGE, MIDDLE], hiddenSelectedCount: 2 });

    expect(publicState(html)).toEqual({
      revision: 7,
      repositoryId: "repo-1",
      selectedOids: [SIDE, ROOT],
      focusedOid: null,
      search: "",
      branch: null,
      rowLimit: HISTORY_PAGE_SIZE,
      snapshotId: null,
      openFileId: null,
    });
    expect(html).toContain("2 hidden by filters");
  });

  it("starts each commit's subject with a dot, hollow for a merge", () => {
    const html = render();

    expect(rowHtml(html, MERGE)).toContain('<td class="subject-cell" role="gridcell" data-tooltip="Merge side"><span class="commit-dot is-merge" role="img" aria-label=');
    expect(rowHtml(html, SIDE)).toContain('<td class="subject-cell" role="gridcell" data-tooltip="Side work"><span class="commit-dot" role="img" aria-label=');
    expect(html).not.toContain('<svg class="graph"');
  });

  it("shows the Automatic base resolution and merge-parent choices", () => {
    const comparison: ComparisonResult = {
      kind: "ready",
      snapshotId: SNAPSHOT_ID,
      base: { kind: "commit", oid: MIDDLE, subject: "Middle work" },
      orderedOids: [MERGE],
      isIncomplete: false,
      files: [],
    };
    const html = render({ selectedOids: [MERGE], mainlines: [{ oid: MERGE, parentNumber: 2 }], comparison });

    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain(`Automatic: <code>${MIDDLE.slice(0, 8)}</code>`);
    expect(html).toContain(`<select class="mainline-select" data-oid="${MERGE}"`);
    expect(html).toContain(`<option value="1" title="Parent 1: ${MIDDLE} Middle work">Parent 1: ${MIDDLE.slice(0, 8)} Middle work</option>`);
    expect(html).toContain(`<option value="2" title="Parent 2: ${SIDE} Side work" selected>Parent 2: ${SIDE.slice(0, 8)} Side work</option>`);
    expect(html).toContain("Replay order");
  });

  it("shows a pinned base by label and hash", () => {
    const html = render({ base: { kind: "pinned", oid: ROOT, label: "v1" }, selectedOids: [MIDDLE] });

    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain(`<span class="base-pinned">v1</span> <code>${ROOT.slice(0, 8)}</code>`);
    expect(html).toContain('id="history-base-input" type="text" placeholder="Commit, branch or tag" aria-label="Pin base to a commit, branch or tag" data-tooltip="Commit, branch or tag to pin as the base; press Enter or Pin" value="v1"');
  });

  it("announces loading and comparing in a live status", () => {
    const loading = render({ operations: { isLoading: true, isResolvingBase: false, isComparing: false } });
    const comparing = render({ selectedOids: [MIDDLE], operations: { isLoading: false, isResolvingBase: false, isComparing: true } });

    expect(loading).toContain('role="status" aria-live="polite" data-tooltip="Loading history…">Loading history…');
    expect(comparing).toContain("Comparing 1 selected commit…");
  });

  it("asks for a base and offers no files when the selection has several minima", () => {
    const html = render({ selectedOids: [MIDDLE, SIDE], comparison: { kind: "needsBase", minimumOids: [MIDDLE, SIDE] } });

    expect(html).toContain("status-warning");
    expect(html).toContain("pin a base to compare");
    expect(html).not.toContain("data-file-id");
    expect(publicState(html).snapshotId).toBeNull();
  });

  it("names the blocking commit and paths without openable files", () => {
    const comparison: ComparisonResult = {
      kind: "blocked",
      base: { kind: "emptyTree" },
      orderedOids: [ROOT, MIDDLE],
      failingOid: MIDDLE,
      paths: ["src/<a>.ts"],
      explanation: "patch does not apply",
    };
    const html = render({ selectedOids: [ROOT, MIDDLE], comparison });

    expect(html).toContain(`Replay stopped at <code>${MIDDLE.slice(0, 8)}</code>`);
    expect(html).toContain('<li data-tooltip="Conflicting path: src/&lt;a&gt;.ts">src/&lt;a&gt;.ts</li>');
    expect(html).toContain(`<li data-oid="${MIDDLE}" class="is-failing" data-tooltip="${MIDDLE} Middle work\nReplay stopped at this commit">`);
    expect(html).toContain("Automatic: empty tree");
    expect(html).not.toContain("data-file-id");
  });

  it("explains a comparison whose changes cancel out", () => {
    const html = render({ selectedOids: [MIDDLE], comparison: ready([]) });

    expect(html).toContain("no net file changes");
    expect(html).not.toContain("data-file-id");
  });

  it("renders file buttons with opaque IDs, rename labels and metadata tooltips", () => {
    const files: ComparisonFile[] = [
      {
        id: "f-rename",
        status: "renamed",
        base: { path: "old.txt", blob: oid(10), mode: "100644" },
        result: { path: "new.txt", blob: oid(11), mode: "100755" },
        contentKind: "text",
      },
      { id: "f-bin", status: "added", base: null, result: { path: "logo.png", blob: oid(12), mode: "100644" }, contentKind: "binary" },
    ];
    const html = render({ selectedOids: [MIDDLE], comparison: ready(files) });

    expect(html).toContain(`data-snapshot-id="${SNAPSHOT_ID}" data-file-id="f-rename" aria-label="Renamed: old.txt → new.txt"`);
    expect(html).toContain("Mode 100644 → 100755");
    expect(html).toContain('data-tooltip="Added: logo.png\nBinary file\nDouble-click or press Enter to open its diff; right-click to copy its path"');
    expect(html).toContain('data-tooltip="Renamed: old.txt → new.txt\nMode 100644 → 100755\nDouble-click or press Enter to open its diff; right-click to copy its path"');
    expect(publicState(html).snapshotId).toBe(SNAPSHOT_ID);
  });

  it("gives each file button the context VS Code passes to its Copy Path menu items, without the text editing items", () => {
    const deleted: ComparisonFile = { id: "f-gone", status: "deleted", base: { path: "gone.txt", blob: oid(10), mode: "100644" }, result: null, contentKind: "text" };
    const html = render({ selectedOids: [MIDDLE], comparison: ready([deleted]) });

    const match = /<button class="file-row[^>]* data-vscode-context="([^"]*)"/.exec(html);
    expect(match).not.toBeNull();
    expect(JSON.parse(decodeAttribute(match![1]!))).toEqual({
      webviewSection: "changedFile",
      snapshotId: SNAPSHOT_ID,
      fileId: "f-gone",
      preventDefaultContextMenuItems: true,
    });
  });

  it("publishes the file the diff panel shows only while its snapshot is the one listed", () => {
    const listed: ComparisonFile = { id: "f-open", status: "added", base: null, result: { path: "a.txt", blob: oid(10), mode: "100644" }, contentKind: "text" };
    const state = { selectedOids: [MIDDLE], comparison: ready([listed]) };

    const shown = render(state, { openedFile: { snapshotId: SNAPSHOT_ID, fileId: "f-open" } });
    const otherSnapshot = render(state, { openedFile: { snapshotId: "7f1c2a7e-1111-4222-8333-944455556666", fileId: "f-open" } });
    const comparing = render({ selectedOids: [MIDDLE] }, { openedFile: { snapshotId: SNAPSHOT_ID, fileId: "f-open" } });

    expect(publicState(shown).openFileId).toBe("f-open");
    expect(publicState(otherSnapshot).openFileId).toBeNull();
    expect(publicState(comparing).openFileId).toBeNull();
  });

  it("renders one page of rows and a Load more action", () => {
    const many = Array.from({ length: HISTORY_PAGE_SIZE + 1 }, (_, index) => commit(oid(100 + index), `c${index}`, []));
    const state = makeState({ history: { commits: many, refs: [], head: null, isTruncated: false } });
    const { html } = new HtmlHistoryRenderer().render(state, makeContext({ visibleOids: many.map((entry) => entry.oid) }));

    expect(html.match(/<tr class="commit-row/g)).toHaveLength(HISTORY_PAGE_SIZE);
    expect(html).toContain(`id="history-load-more" class="load-more" data-row-limit="${HISTORY_PAGE_SIZE * 2}" data-tooltip="Show the next 1 commit">Load more (1 more)`);
  });

  it("reads only the rendered rows' commits on render and Load more, and not on selection change", () => {
    const parentReads = new Map<number, number>();
    const chain = Array.from({ length: 1_000 }, (_, index) => {
      const { parents, ...fields } = commit(oid(100 + index), `c${index}`, index === 999 ? [] : [oid(101 + index)]);
      return Object.defineProperty(fields, "parents", {
        enumerable: true,
        get: () => {
          parentReads.set(index, (parentReads.get(index) ?? 0) + 1);
          return parents;
        },
      }) as HistoryCommit;
    });
    const state = makeState({ history: { commits: chain, refs: [], head: null, isTruncated: false } });
    const visibleOids = chain.map((entry) => entry.oid);
    const renderer = new HtmlHistoryRenderer();
    const contextFor = (rowLimit: number): HistoryRenderContext => makeContext({
      visibleOids,
      presentation: { search: "", branchChoice: null, branch: null, focusedOid: null, rowLimit },
    });
    const deepestRead = (): number => Math.max(...parentReads.keys());
    const totalReads = (): number => [...parentReads.values()].reduce((sum, count) => sum + count, 0);

    const firstPage = contextFor(HISTORY_PAGE_SIZE);
    const { page } = renderer.render(state, firstPage);
    expect(deepestRead()).toBe(HISTORY_PAGE_SIZE - 1);

    const readsBefore = totalReads();
    const selected = renderer.update({ ...state, selectedOids: [oid(150)] }, firstPage, page);
    expect(totalReads() - readsBefore).toBeLessThanOrEqual(5);

    renderer.update(state, { ...firstPage, presentation: { ...firstPage.presentation, rowLimit: HISTORY_PAGE_SIZE * 2 } }, selected.page);
    expect(deepestRead()).toBe(HISTORY_PAGE_SIZE * 2 - 1);
  });

  describe("update", () => {
    function chain(count: number): HistoryData {
      const commits = Array.from({ length: count }, (_, index) => commit(oid(100 + index), `c${index}`, index === count - 1 ? [] : [oid(101 + index)]));
      return { commits, refs: [], head: null, isTruncated: false };
    }

    function rowsIn(markup: string): string[] {
      return [...markup.matchAll(/<tr class="commit-row[^"]*" role="row" data-oid="([0-9a-f]+)"/g)].map((match) => match[1]!);
    }

    it("sends only the regions a selection changes, with the new state and no rows", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext();
      const { page } = renderer.render(makeState(), context);

      const { update } = renderer.update(makeState({ selectedOids: [MIDDLE] }), { ...context, wireRevision: 8 }, page);

      expect(update.type).toBe("update");
      expect(update.state).toMatchObject({ revision: 8, selectedOids: [MIDDLE] });
      expect(update.regions).not.toHaveProperty("history-commits");
      expect(update.regions["history-selection"]).toContain("1 selected");
      expect(update.appendedRows).toBe("");
    });

    it("sends Select branch again only when its state changes", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext();
      const { page } = renderer.render(makeState(), context);

      const unchanged = renderer.update(makeState(), { ...context, wireRevision: 8 }, page);
      const changed = renderer.update(makeState(), { ...context, wireRevision: 9, selectBranch: { isEnabled: false, title: "Finding the commits on feature…" } }, unchanged.page);

      expect(unchanged.update.regions).not.toHaveProperty("history-select-branch");
      expect(changed.update.regions["history-select-branch"]).toContain('data-tooltip="Finding the commits on feature…"');
      expect(changed.update.regions["history-select-branch"]).toContain(" disabled>");
    });

    it("sends the highlight mode button again only when the mode changes", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext();
      const { page } = renderer.render(makeState(), context);

      const unchanged = renderer.update(makeState(), { ...context, wireRevision: 8 }, page);
      const changed = renderer.update(makeState(), { ...context, wireRevision: 9, highlightMode: "gutter" }, unchanged.page);

      expect(unchanged.update.regions).not.toHaveProperty("history-highlight-changes");
      expect(changed.update.regions["history-highlight-changes"]).toContain('aria-pressed="mixed"');
    });

    it("sends a change of the file the diff panel shows as state alone", () => {
      const renderer = new HtmlHistoryRenderer();
      const listed: ComparisonFile = { id: "f-open", status: "added", base: null, result: { path: "a.txt", blob: oid(10), mode: "100644" }, contentKind: "text" };
      const state = makeState({ selectedOids: [MIDDLE], comparison: ready([listed]) });
      const context = makeContext();
      const { page } = renderer.render(state, context);

      const { update } = renderer.update(state, { ...context, wireRevision: 8, openedFile: { snapshotId: SNAPSHOT_ID, fileId: "f-open" } }, page);

      expect(update.state).toMatchObject({ revision: 8, openFileId: "f-open" });
      expect(update.regions).toEqual({});
      expect(update.appendedRows).toBe("");
    });

    it("renders the branch filter again only when the history or branch changes", () => {
      const renderer = new HtmlHistoryRenderer();
      let refReads = 0;
      const data = Object.defineProperty({ ...history }, "refs", {
        get: () => {
          refReads += 1;
          return history.refs;
        },
      });
      const context = makeContext();
      const { page } = renderer.render(makeState({ history: data }), context);
      const readsAfterRender = refReads;

      const selected = renderer.update(makeState({ history: data, selectedOids: [MIDDLE] }), context, page);
      expect(refReads).toBe(readsAfterRender);

      const branch = { ref: "refs/heads/main", tipOid: MERGE };
      const filtered = renderer.update(makeState({ history: data }), { ...context, presentation: { ...context.presentation, branchChoice: branch.ref, branch } }, selected.page);
      expect(refReads).toBeGreaterThan(readsAfterRender);
      expect(filtered.update.regions["history-branch"]).toContain(`<option value="refs/heads/main" data-kind="localBranch" selected>main</option>`);
      const readsAfterFilter = refReads;

      renderer.update(makeState({ history: data }), { ...context, presentation: { ...context.presentation, branchChoice: branch.ref, branch: { ...branch } } }, filtered.page);
      expect(refReads).toBe(readsAfterFilter);
    });

    it("sends no regions when only the focus moves without changing the details", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext();
      const { page } = renderer.render(makeState(), context);

      const { update } = renderer.update(makeState(), { ...context, presentation: { ...context.presentation, focusedOid: null } }, page);

      expect(update.regions).toEqual({});
    });

    it("appends only the rows a larger limit adds, without moving the tab stop", () => {
      const renderer = new HtmlHistoryRenderer();
      const data = chain(HISTORY_PAGE_SIZE * 2 + 50);
      const context = makeContext({ visibleOids: data.commits.map((entry) => entry.oid) });
      const { page } = renderer.render(makeState({ history: data }), context);

      const { update, page: next } = renderer.update(
        makeState({ history: data }),
        { ...context, presentation: { ...context.presentation, rowLimit: HISTORY_PAGE_SIZE * 2 } },
        page,
      );

      expect(update.regions).not.toHaveProperty("history-commits");
      expect(rowsIn(update.appendedRows)).toEqual(data.commits.slice(HISTORY_PAGE_SIZE, HISTORY_PAGE_SIZE * 2).map((entry) => entry.oid));
      expect(update.appendedRows).not.toContain('tabindex="0"');
      expect(update.regions["history-commit-footer"]).toContain("Load more (50 more)");
      expect(next.rows.count).toBe(HISTORY_PAGE_SIZE * 2);
    });

    it("replaces the table, escaped, when the filters change", () => {
      const renderer = new HtmlHistoryRenderer();
      const data: HistoryData = { ...history, commits: history.commits.map((entry) => entry.oid === SIDE ? { ...entry, subject: "<b>side</b>" } : entry) };
      const context = makeContext();
      const { page } = renderer.render(makeState({ history: data }), context);

      const { update } = renderer.update(makeState({ history: data }), { ...context, visibleOids: [SIDE, ROOT] }, page);
      const table = update.regions["history-commits"] ?? "";

      expect(table.startsWith('<table id="history-commits"')).toBe(true);
      expect(rowsIn(table)).toEqual([SIDE, ROOT]);
      expect(table).toContain("&lt;b&gt;side&lt;/b&gt;");
      expect(table).not.toContain("<b>");
    });

    it("sends every region whose markup changed when the history is reloaded", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext();
      const { page } = renderer.render(makeState({ history: null, operations: { isLoading: true, isResolvingBase: false, isComparing: false } }), { ...context, visibleOids: [] });

      const { update }: { update: HistoryUpdate } = renderer.update(makeState({ history: { ...history, isTruncated: true } }), context, page);

      expect(rowsIn(update.regions["history-commits"] ?? "")).toEqual(history.commits.map((entry) => entry.oid));
      expect(Object.keys(update.regions)).toEqual(expect.arrayContaining(["history-commits", "history-branch", "history-status", "history-commit-footer"]));
    });
  });

  it("says how many of the newest commits a truncated history shows, with thousands separators", () => {
    const many = Array.from({ length: 1_234 }, (_, index) => commit(oid(100 + index), `c${index}`, []));
    const state = makeState({ history: { commits: many, refs: [], head: null, isTruncated: true } });

    const { html } = new HtmlHistoryRenderer().render(state, makeContext({ visibleOids: many.map((entry) => entry.oid) }));

    expect(html).toContain('role="status" aria-live="polite" data-tooltip="Showing the newest 1,234 commits; select commits to see their changes">Showing the newest 1,234 commits; select commits to see their changes');
    expect(html).toContain('<p id="history-truncated" class="truncated-note" data-tooltip="The jwDiffer.historyMaxCommits setting caps how many commits are loaded">Showing the newest 1,234 commits. Older history is not loaded; raise the <code>jwDiffer.historyMaxCommits</code> setting to load more.</p>');
    expect(html).toContain("Load more (1,034 more)");
  });

  it("keeps the truncation note when filters hide every commit, and other statuses take precedence", () => {
    const truncated: HistoryData = { ...history, isTruncated: true };

    const filtered = render({ history: truncated }, { visibleOids: [] });
    const comparing = render({ history: truncated, selectedOids: [MIDDLE], operations: { isLoading: false, isResolvingBase: false, isComparing: true } });

    expect(filtered).toContain("No commits match the filters");
    expect(filtered).toContain('id="history-truncated"');
    expect(comparing).toContain("Comparing 1 selected commit…");
    expect(comparing).toContain('id="history-truncated"');
  });

  it("offers only branches whose tip is loaded and keeps a selected loaded branch", () => {
    const unloadedTip = oid(99);
    const refs: HistoryData["refs"] = [
      { kind: "localBranch", name: "main", oid: MERGE },
      { kind: "remoteBranch", name: "origin/old", oid: unloadedTip },
      { kind: "localBranch", name: "side", oid: SIDE },
    ];
    const presentation = { search: "", branchChoice: "refs/heads/side", branch: { ref: "refs/heads/side", tipOid: SIDE }, focusedOid: null, rowLimit: HISTORY_PAGE_SIZE };

    const html = render({ history: { ...history, refs, isTruncated: true } }, { presentation });

    expect(html).not.toContain("origin/old");
    expect(html).toContain(`<option value="">All branches</option>`);
    expect(html).toContain(`<option value="refs/heads/main" data-kind="localBranch">main</option>`);
    expect(html).toContain(`<option value="refs/heads/side" data-kind="localBranch" selected>side</option>`);
  });

  it("names each branch option by its ref, gives its kind and selects the chosen one among refs sharing its tip", () => {
    const refs: HistoryData["refs"] = [
      { kind: "localBranch", name: "main", oid: MERGE },
      { kind: "remoteBranch", name: "origin/main", oid: MERGE },
      { kind: "localBranch", name: "origin/main", oid: MERGE },
      { kind: "head", name: "HEAD", oid: SIDE },
      { kind: "tag", name: "v2", oid: MERGE },
    ];
    const presentation = { search: "", branchChoice: "refs/heads/origin/main", branch: { ref: "refs/heads/origin/main", tipOid: MERGE }, focusedOid: null, rowLimit: HISTORY_PAGE_SIZE };

    const html = render({ history: { ...history, refs } }, { presentation });

    const options = [...html.matchAll(/<option value="([^"]*)"(?: data-kind="([^"]+)")?( selected)?>([^<]*)<\/option>/g)]
      .filter((match) => ["", "checked-out", "HEAD"].includes(match[1]!) || match[1]!.startsWith("refs/"))
      .map(([, value, kind, selected, label]) => `${value} ${kind ?? "-"}${selected ?? ""} ${label}`);
    expect(options).toEqual([
      " - All branches",
      "checked-out - Checked out branch",
      "refs/heads/main localBranch main",
      "refs/remotes/origin/main remoteBranch origin/main",
      "refs/heads/origin/main localBranch selected origin/main",
      "HEAD head HEAD",
    ]);
    expect(publicState(html).branch).toBe("refs/heads/origin/main");
  });

  it("selects the checked-out branch option, named after HEAD's branch", () => {
    const presentation = { search: "", branchChoice: "checked-out", branch: { ref: "refs/heads/main", tipOid: MERGE }, focusedOid: null, rowLimit: HISTORY_PAGE_SIZE };

    const html = render({ history: { ...history, head: { branch: "main", oid: MERGE } } }, { presentation });

    expect(html).toContain(`<option value="">All branches</option><option value="checked-out" selected>Checked out branch (main)</option>`);
    expect(html).toContain(`<option value="refs/heads/main" data-kind="localBranch">main</option>`);
    expect(publicState(html).branch).toBe("checked-out");
  });

  it("says the checked-out option shows a detached HEAD's commit", () => {
    const presentation = { search: "", branchChoice: "checked-out", branch: { ref: "HEAD", tipOid: SIDE }, focusedOid: null, rowLimit: HISTORY_PAGE_SIZE };

    const html = render({ history: { ...history, head: { branch: null, oid: SIDE } } }, { presentation });

    expect(html).toContain(`<option value="checked-out" selected>Checked out (detached HEAD)</option>`);
  });

  it("selects All branches without a branch filter", () => {
    const html = render();

    expect(html).toContain(`<option value="" selected>All branches</option>`);
    expect(html).toContain(`<option value="refs/heads/main" data-kind="localBranch">main</option>`);
  });

  it("shows no truncation note for a complete history", () => {
    const html = render();

    expect(html).toContain("Select commits to see their changes");
    expect(html).not.toContain("Showing the newest");
    expect(html).not.toContain("history-truncated");
  });

  it("escapes hostile metadata everywhere", () => {
    const hostile = "<img src=x onerror=alert(1)> \"quoted\"";
    const hostileHistory: HistoryData = {
      commits: [{ ...commit(ROOT, hostile, []), author: hostile }],
      refs: [{ kind: "localBranch", name: hostile, oid: ROOT }],
      head: null,
      isTruncated: false,
    };
    const html = render(
      { history: hostileHistory, selectedOids: [ROOT], error: { operation: "compare", message: hostile } },
      {
        repositories: [{ id: "repo-1", name: hostile, path: hostile }],
        presentation: { search: hostile, branchChoice: null, branch: null, focusedOid: ROOT, rowLimit: HISTORY_PAGE_SIZE },
        visibleOids: [ROOT],
      },
    );

    expect(html).not.toContain("<img");
    expect(html).not.toContain("\"quoted\"");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &quot;quoted&quot;");
    expect(publicState(html).search).toBe(hostile);
  });

  it("allows only the nonce script and local styles", () => {
    const html = render();

    expect(html).toContain(`content="default-src 'none'; style-src res:; script-src 'nonce-${NONCE}'"`);
    expect(html).toContain(`<script nonce="${NONCE}" src="res://fuzzyMatch.js"></script>
<script nonce="${NONCE}" src="res://branchFilter.js"></script>
<script nonce="${NONCE}" src="res://tooltip.js"></script>
<script nonce="${NONCE}" src="res://history.js"></script>`);
    expect(html.match(/<script/g)).toHaveLength(4);
    expect(html).toContain(`<link href="res://history.css" rel="stylesheet">\n<link href="res://tooltip.css" rel="stylesheet">`);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(() => new HtmlHistoryRenderer().render(makeState(), makeContext({ nonce: "x'; script-src *" }))).toThrow();
  });

  it("labels the grid and every control", () => {
    const html = render({ selectedOids: [MERGE] });

    expect(html).toContain('role="grid" aria-label="Commits" aria-multiselectable="true"');
    for (const id of ["history-repository", "history-search", "history-branch-input", "history-branch-list", "history-branch-local-only", "history-select-branch", "history-highlight-changes", "history-base-input"]) {
      expect(html).toMatch(new RegExp(`id="${id}"[^>]*aria-label="[^"]+"`));
    }
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-controls="history-branch-list"');
    expect(html).toContain('<select id="history-branch" hidden>');
    expect(html).toContain('<button id="history-clear-selection" class="tool" data-tooltip="Deselect every commit">Clear</button>');
    expect(html).toContain('<button id="history-branch-local-only" class="option-toggle" data-tooltip="Show local branches only" aria-label="Show local branches only" aria-pressed="false"><svg ');
    expect(html).toContain('<option value="" selected>All branches</option>');
  });

  it("renders Refresh as a toolbar icon button with a tooltip and an accessible name", () => {
    const button = render().match(/<button id="history-refresh"[^>]*>(.*?)<\/button>/)!;

    expect(button[0]).toContain('<button id="history-refresh" class="icon-button toolbar-action" data-tooltip="Reload history" aria-label="Refresh history">');
    expect(button[1]).toMatch(/^<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">.*<\/svg>$/);
    expect(button[1]).toContain('stroke="currentColor"');
  });

  it("renders Select branch with its action as the tooltip, disabled when it cannot act", () => {
    const enabled = render();
    const disabled = render({}, { selectBranch: { isEnabled: false, title: "<main> has no upstream & so on" } });

    expect(enabled).toContain('<button id="history-select-branch" class="icon-button" data-tooltip="Select every commit on feature that is not on main" aria-label="Select branch commits"><svg ');
    expect(disabled).toContain('<button id="history-select-branch" class="icon-button" data-tooltip="&lt;main&gt; has no upstream &amp; so on" aria-label="Select branch commits" disabled><svg ');
  });

  it("renders the highlight mode as a released, half pressed or pressed icon button whose tooltip names the mode and the next", () => {
    const off = render();
    const gutter = render({}, { highlightMode: "gutter" });
    const gutterAndText = render({}, { highlightMode: "gutterAndText" });

    const name = "Highlight the lines the selected changes made in open editors";
    const button = (title: string, pressed: string) =>
      `<button id="history-highlight-changes" class="option-toggle" data-tooltip="${title}" aria-label="${name}" aria-pressed="${pressed}"><svg `;
    expect(off).toContain(button("Highlight selected changes: Off. Click to mark the changed lines in the editor gutter", "false"));
    expect(gutter).toContain(button("Highlight selected changes: Gutter. Click to also highlight the text of the changed lines", "mixed"));
    expect(gutterAndText).toContain(button("Highlight selected changes: Gutter + text. Click to turn off", "true"));
  });

  it("draws the highlight mode button's icon differently in each mode", () => {
    const icons = (["off", "gutter", "gutterAndText"] as const).map((highlightMode) =>
      /<button id="history-highlight-changes"[^>]*>(<svg .*?<\/svg>)/.exec(render({}, { highlightMode }))![1]
    );

    expect(new Set(icons).size).toBe(3);
  });

  it("reports an empty repository and a load error", () => {
    expect(render({ history: { commits: [], refs: [], head: null, isTruncated: false } }, { visibleOids: [] })).toContain("This repository has no commits");
    expect(render({ error: { operation: "load", message: "git missing" } })).toContain("Could not load history: git missing");
  });
});

describe("HtmlHistoryRenderer working-change rows", () => {
  const CHANGES: WorkingChangeSummary = { staged: 1, unstaged: 3, untracked: 1, conflicted: 0, isTruncated: false, contentKey: "k1" };
  const BOTH: readonly WorkingChangeId[] = [UNSTAGED_CHANGES_ID, STAGED_CHANGES_ID];
  /** `main` (MERGE) is checked out, so HEAD is the first commit row. */
  const checkedOut: HistoryData = { ...history, head: { oid: MERGE, branch: "main" } };

  function renderWorking(state: Partial<HistoryState> = {}, context: Partial<HistoryRenderContext> = {}): string {
    return render({ history: checkedOut, workingChanges: CHANGES, ...state }, { visibleWorkingIds: BOTH, ...context });
  }

  function focusing(id: string): Partial<HistoryRenderContext> {
    return { presentation: { search: "", branchChoice: null, branch: null, focusedOid: id, rowLimit: HISTORY_PAGE_SIZE } };
  }

  /** The `data-oid` of every row in table order. */
  function rowIds(html: string): readonly string[] {
    return [...html.matchAll(/<tr class="commit-row[^"]*" role="row" data-oid="([^"]+)"/g)].map((match) => match[1]!);
  }

  it("lists Unstaged then Staged above the commits in their own body", () => {
    const html = renderWorking();

    expect(rowIds(html)).toEqual([...BOTH, MERGE, SIDE, MIDDLE, ROOT]);
    expect(html.indexOf('<tbody id="history-working-rows" class="working-rows">')).toBeLessThan(html.indexOf('<tbody class="commit-rows">'));
    expect(html).toContain('aria-rowcount="7"');
    expect(rowFor(html, UNSTAGED_CHANGES_ID)).toContain('tabindex="0"');
    expect(rowFor(html, MERGE)).toContain('tabindex="-1"');
  });

  it("labels each row with its count, a full tooltip and no hash", () => {
    const html = renderWorking();
    const staged = rowHtml(html, STAGED_CHANGES_ID);
    const unstaged = rowHtml(html, UNSTAGED_CHANGES_ID);

    expect(staged).toContain('aria-label="Staged changes, 1 file"');
    expect(staged).toContain('data-tooltip="Staged changes: 1 file in the index compared with HEAD. Select to include them; they replay after any selected commits."');
    expect(unstaged).toContain('aria-label="Unstaged changes, 3 files"');
    expect(unstaged).toContain('data-tooltip="Unstaged changes: 3 files on disk compared with the index, including 1 untracked. Unsaved editor text is not included."');
    expect(unstaged).toContain('<span class="commit-dot is-working" role="img" aria-label="Uncommitted changes on top of HEAD" data-tooltip="Uncommitted changes on top of HEAD"></span>');
    expect(unstaged).toContain('<td class="hash-cell" role="gridcell" data-tooltip="Not a commit"><code>—</code></td>');
  });

  it("names working changes by label when they are among several earliest selections", () => {
    const comparison: ComparisonResult = { kind: "needsBase", minimumOids: [MIDDLE, STAGED_CHANGES_ID] };
    const html = renderWorking({ selectedOids: [MIDDLE, STAGED_CHANGES_ID], comparison });

    expect(html).toContain(`(<code>${MIDDLE.slice(0, 8)}</code>, Staged changes); pin a base to compare`);
    expect(html).not.toContain("<code>working:");
  });

  it("marks conflicts on the Unstaged row and says when paths were cut off", () => {
    const html = renderWorking({ workingChanges: { ...CHANGES, conflicted: 2, isTruncated: true } });
    const unstaged = rowHtml(html, UNSTAGED_CHANGES_ID);

    expect(unstaged).toContain('aria-label="Unstaged changes, 3+ files"');
    expect(unstaged).toContain('<span class="working-conflicts" data-tooltip="2 conflicted files use the HEAD version in the index.">2 conflicts</span>');
    expect(unstaged).toContain("Only the first 5,000 paths are counted, so a comparison of them is incomplete.");
    expect(rowHtml(html, STAGED_CHANGES_ID)).toContain("Only the first 5,000 paths are counted.\"");
    expect(rowHtml(html, STAGED_CHANGES_ID)).not.toContain("working-conflicts");
  });

  it("heads the changed files of an incomplete comparison with what was left out", () => {
    const complete = renderWorking({ selectedOids: [UNSTAGED_CHANGES_ID], comparison: { ...ready([]), isIncomplete: false } });
    const incomplete = renderWorking({ selectedOids: [UNSTAGED_CHANGES_ID], comparison: { ...ready([]), isIncomplete: true } });

    expect(complete).not.toContain("history-files-incomplete");
    expect(incomplete).toContain(">Incomplete: only the first 5,000 changed files are compared</p>");
    expect(incomplete).toMatch(/<p id="history-files-incomplete" class="truncated-note" data-tooltip="[^"]*5,000[^"]*">/);
  });

  it("shows no rows when none are visible", () => {
    const html = renderWorking({}, { visibleWorkingIds: [] });

    expect(rowIds(html)).toEqual([MERGE, SIDE, MIDDLE, ROOT]);
    expect(html).not.toContain("is-working");
  });

  it("describes a focused working change in the details", () => {
    const html = renderWorking({}, focusing(STAGED_CHANGES_ID));
    const details = html.slice(html.indexOf('<section id="history-details"'));

    expect(details).toContain('<p class="details-subject" data-tooltip="Staged changes">Staged changes</p>');
    expect(details).toContain('<p class="details-working" data-tooltip="Staged changes: 1 file in the index');
    expect(rowFor(html, STAGED_CHANGES_ID)).toContain("is-focused");
  });

  it("spaces the working change description like a commit's detail fields", () => {
    const css = fs.readFileSync(path.join(__dirname, "..", "..", "media", "history.css"), "utf8");
    const margin = (selector: string) => css.match(new RegExp(`\\n\\${selector} \\{[^}]*\\bmargin: ([^;]+);`))?.[1];

    expect(margin(".details-working")).toBeDefined();
    expect(margin(".details-working")).toBe(margin(".details-fields"));
  });

  it("draws the dots of a selected row, commit or working change, in the row's text colour", () => {
    const css = fs.readFileSync(path.join(__dirname, "..", "..", "media", "history.css"), "utf8");

    expect(css).toMatch(/\n\.commit-row\.is-selected \.commit-dot \{\s*--commit-dot: currentColor;\s*\}/);
  });

  it("draws the ref labels and working change counts of a selected row in the row's text colour", () => {
    const css = fs.readFileSync(path.join(__dirname, "..", "..", "media", "history.css"), "utf8");
    const inheritingSelectors = [...css.matchAll(/\n([^{}/]+)\{\s*color: inherit;\s*\}/g)]
      .flatMap((match) => match[1].split(",").map((selector) => selector.trim()));

    for (const element of [".ref-label", ".working-count", ".working-conflicts"]) {
      expect(inheritingSelectors).toContain(`.commit-row.is-selected ${element}`);
    }
  });

  it("names working changes in the status and in an unborn repository", () => {
    const comparing = renderWorking({ selectedOids: [MIDDLE, STAGED_CHANGES_ID], operations: { isLoading: false, isResolvingBase: false, isComparing: true } });
    const unborn = renderWorking({ history: { commits: [], refs: [], head: null, isTruncated: false } }, { visibleOids: [] });

    expect(comparing).toContain("Comparing 1 selected commit and staged changes…");
    expect(unborn).not.toContain("This repository has no commits");
    expect(rowIds(unborn)).toEqual(BOTH);
  });

  describe("update", () => {
    it("replaces only the working rows when their counts change", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext({ visibleWorkingIds: BOTH });
      const state = makeState({ history: checkedOut, workingChanges: CHANGES });
      const { page } = renderer.render(state, context);

      const { update } = renderer.update({ ...state, workingChanges: { ...CHANGES, unstaged: 4 } }, context, page);

      expect(update.regions).not.toHaveProperty("history-commits");
      expect(update.regions["history-working-rows"]).toContain('aria-label="Unstaged changes, 4 files"');
      expect(update.appendedRows).toBe("");
    });

    it("replaces the whole table when a row appears", () => {
      const renderer = new HtmlHistoryRenderer();
      const context = makeContext();
      const state = makeState({ history: checkedOut, workingChanges: CHANGES });
      const { page } = renderer.render(state, context);

      const { update } = renderer.update(state, { ...context, visibleWorkingIds: [STAGED_CHANGES_ID] }, page);
      const table = update.regions["history-commits"] ?? "";

      expect(rowIds(table)).toEqual([STAGED_CHANGES_ID, MERGE, SIDE, MIDDLE, ROOT]);
      expect(update.regions).not.toHaveProperty("history-working-rows");
    });
  });
});

describe("HtmlHistoryRenderer tooltips", () => {
  /** The opening tag of every visible button, input and select; a `hidden` one cannot be hovered. */
  function controls(html: string): readonly string[] {
    return [...html.matchAll(/<(?:button|input|select)\b[^>]*>/g)].map((match) => match[0]).filter((tag) => !/\shidden[\s>]/.test(tag));
  }

  function tooltipOf(tag: string): string | undefined {
    const match = / data-tooltip="([^"]*)"/.exec(tag);
    return match ? decodeAttribute(match[1]!) : undefined;
  }

  /** The opening tag of the element with `id`. */
  function tagById(html: string, id: string): string {
    const match = new RegExp(`<[a-z]+ id="${id}"[^>]*>`).exec(html);
    if (!match) {
      throw new Error(`no #${id}`);
    }
    return match[0];
  }

  function readyWith(fields: Partial<ReadyResult>): ReadyResult {
    return { kind: "ready", snapshotId: SNAPSHOT_ID, base: { kind: "commit", oid: ROOT, subject: "Initial" }, orderedOids: [MIDDLE], files: [], isIncomplete: false, ...fields };
  }

  const files: readonly ComparisonFile[] = [
    { id: "f-a", status: "modified", base: { path: "a.txt", blob: oid(10), mode: "100644" }, result: { path: "a.txt", blob: oid(11), mode: "100644" }, contentKind: "text" },
  ];
  const many = Array.from({ length: HISTORY_PAGE_SIZE + 1 }, (_, index) => commit(oid(100 + index), `c${index}`, index === HISTORY_PAGE_SIZE ? [] : [oid(101 + index)]));
  const pages: Readonly<Record<string, string>> = {
    "a ready comparison of a merge": render(
      { selectedOids: [MERGE, MIDDLE], comparison: readyWith({ files, orderedOids: [MIDDLE, MERGE] }) },
      { hiddenSelectedCount: 1, presentation: { search: "", branchChoice: null, branch: null, focusedOid: MERGE, rowLimit: HISTORY_PAGE_SIZE } },
    ),
    "a pinned base and a blocked replay": render({
      base: { kind: "pinned", oid: ROOT, label: "v1" },
      selectedOids: [MIDDLE],
      comparison: { kind: "blocked", base: { kind: "commit", oid: ROOT, subject: "Initial" }, orderedOids: [MIDDLE], failingOid: MIDDLE, paths: ["a.txt"], explanation: "conflict" },
    }),
    "no repository and no history": render(
      { history: null },
      { repositories: [], activeRepositoryId: null, visibleOids: [], selectBranch: { isEnabled: false, title: "No repository is open to select a branch in" } },
    ),
    "working-change rows": render(
      { history: { ...history, head: { oid: MERGE, branch: "main" } }, workingChanges: { staged: 1, unstaged: 2, untracked: 1, conflicted: 1, isTruncated: false, contentKey: "k1" }, selectedOids: [STAGED_CHANGES_ID] },
      { visibleWorkingIds: [UNSTAGED_CHANGES_ID, STAGED_CHANGES_ID] },
    ),
    "a truncated history with Load more": render(
      { history: { commits: many, refs: [], head: null, isTruncated: true } },
      { visibleOids: many.map((entry) => entry.oid) },
    ),
  };

  it.each(Object.keys(pages))("gives every visible button, input and select a tooltip with %s", (name) => {
    const tags = controls(pages[name]!);

    expect(tags.length).toBeGreaterThan(5);
    expect(tags.filter((tag) => !tooltipOf(tag)?.trim())).toEqual([]);
  });

  // A native `title` tooltip would show beside the client's own; a select's options keep theirs, as their open list is
  // drawn outside the page, where the client's tooltip cannot reach.
  it.each(Object.keys(pages))("leaves native tooltips to select options only with %s", (name) => {
    const titled = [...pages[name]!.matchAll(/<([a-z0-9]+)\b[^>]*\stitle="/g)].map((match) => match[1]);

    expect(titled.filter((tag) => tag !== "option")).toEqual([]);
  });

  it("explains every column header and toolbar label", () => {
    const html = render();
    const headers = [...html.matchAll(/<th\b[^>]*>/g)].map((match) => match[0]);

    expect(headers).toHaveLength(4);
    expect(headers.filter((tag) => !tooltipOf(tag))).toEqual([]);
    expect(html).toMatch(/<span class="label" data-tooltip="[^"]+">Base:<\/span>/);
    expect(tooltipOf(tagById(html, "history-search"))).toContain("subject or hash");
  });

  it("classes each column header like its cells, so a narrow pane shrinks and hides both together", () => {
    const headers = [...render().matchAll(/<th\b[^>]*>/g)].map((match) => match[0]);

    expect(headers.map((tag) => tag.match(/\bclass="([^"]+)"/)?.[1])).toEqual(["subject-cell", "author-cell", "date-cell", "hash-cell"]);
  });

  it("shows each cell's full value: subject, author, date with its time zone and hash", () => {
    const html = render();
    const row = rowHtml(html, MERGE);

    expect(row).toContain('<td class="subject-cell" role="gridcell" data-tooltip="Merge side">');
    expect(row).toContain('<td class="author-cell" role="gridcell" data-tooltip="Ada">');
    expect(row).toContain('<td class="date-cell" role="gridcell" data-tooltip="2026-03-04 05:06:07 +02:00">');
    expect(row).toContain(`<td class="hash-cell" role="gridcell" data-tooltip="${MERGE}">`);
    expect(row).toContain(`<span class="commit-dot is-merge" role="img" aria-label="Merge commit; parents: ${MIDDLE.slice(0, 8)}, ${SIDE.slice(0, 8)}" data-tooltip="Merge commit; parents: ${MIDDLE.slice(0, 8)}, ${SIDE.slice(0, 8)}"></span>`);
    expect(rowHtml(html, SIDE)).toContain(`<span class="commit-dot" role="img" aria-label="Parent: ${ROOT.slice(0, 8)}" data-tooltip="Parent: ${ROOT.slice(0, 8)}"></span>`);
    expect(rowHtml(html, ROOT)).toContain('<span class="commit-dot" role="img" aria-label="Root commit: no parents" data-tooltip="Root commit: no parents"></span>');
    expect(row).toContain('<span class="ref-label ref-local" data-tooltip="Local branch: main">main</span>');
    expect(rowHtml(html, ROOT)).toContain('<span class="ref-label ref-tag" data-tooltip="Tag: v1">v1</span>');
  });

  it("labels a commit with every ref that points at it, in the order the history lists them", () => {
    const refs: HistoryData["refs"] = [
      { kind: "tag", name: "v2", oid: MERGE },
      { kind: "remoteBranch", name: "origin/main", oid: MERGE },
      { kind: "tag", name: "v1", oid: ROOT },
      { kind: "head", name: "HEAD", oid: MERGE },
      { kind: "localBranch", name: "main", oid: MERGE },
    ];

    const html = render({ history: { ...history, refs } });

    const labels = [...rowHtml(html, MERGE).matchAll(/<span class="ref-label [^"]+" data-tooltip="[^"]*">[^<]*<\/span>/g)].map((match) => match[0]);
    expect(labels).toEqual([
      '<span class="ref-label ref-tag" data-tooltip="Tag: v2">v2</span>',
      '<span class="ref-label ref-remote" data-tooltip="Remote branch: origin/main">origin/main</span>',
      '<span class="ref-label ref-head" data-tooltip="Detached HEAD">HEAD</span>',
      '<span class="ref-label ref-local" data-tooltip="Local branch: main">main</span>',
    ]);
  });

  it("shows UTC dates with an explicit offset and unexpected dates as given", () => {
    const dated = (authoredDate: string): HistoryData => ({ ...history, commits: [{ ...commit(ROOT, "Initial", []), authoredDate }] });

    expect(render({ history: dated("2026-03-04T05:06:07Z") }, { visibleOids: [ROOT] })).toContain('data-tooltip="2026-03-04 05:06:07 +00:00"');
    expect(render({ history: dated("yesterday") }, { visibleOids: [ROOT] })).toContain('<td class="date-cell" role="gridcell" data-tooltip="yesterday">');
  });

  it("names the full hashes, author and date in the commit details", () => {
    const html = render({}, { presentation: { search: "", branchChoice: null, branch: null, focusedOid: MERGE, rowLimit: HISTORY_PAGE_SIZE } });
    const details = html.slice(html.indexOf('<section id="history-details"'));

    expect(details).toContain('<p class="details-subject" data-tooltip="Merge side">');
    expect(details).toContain(`<dd data-tooltip="${MERGE}">`);
    expect(details).toContain('<dd data-tooltip="Ada">Ada</dd>');
    expect(details).toContain('<dd data-tooltip="2026-03-04 05:06:07 +02:00">');
    expect(details).toContain(`<code data-tooltip="${MIDDLE} Middle work">${MIDDLE.slice(0, 8)}</code>`);
  });

  it("says why Clear is disabled and what it does when enabled", () => {
    expect(tooltipOf(tagById(render(), "history-clear-selection"))).toBe("Nothing to clear: no commits are selected");
    expect(tooltipOf(tagById(render({ selectedOids: [MIDDLE] }), "history-clear-selection"))).toBe("Deselect every commit");
  });

  it("says what Automatic does in its current state", () => {
    const pinned = render({ base: { kind: "pinned", oid: ROOT, label: "v1" } });

    expect(tooltipOf(tagById(render(), "history-base-automatic"))).toMatch(/^The base is chosen automatically/);
    expect(tooltipOf(tagById(pinned, "history-base-automatic"))).toMatch(/^Unpin the base/);
  });

  it("shows the base in full: pinned label, full hash and subject, or what Automatic resolved to", () => {
    const pinned = render({ base: { kind: "pinned", oid: ROOT, label: "v1" } });
    const automatic = render({ selectedOids: [MIDDLE], comparison: ready([]) });
    const emptyTree = render({ selectedOids: [ROOT], comparison: readyWith({ base: { kind: "emptyTree" } }) });
    const index = render({ selectedOids: [MIDDLE], comparison: readyWith({ base: { kind: "index" } }) });

    expect(tooltipOf(tagById(pinned, "history-base-current"))).toBe(`Pinned base: v1 ${ROOT} Initial`);
    expect(tooltipOf(tagById(automatic, "history-base-current"))).toBe(`Automatic base: ${ROOT} Initial`);
    expect(tooltipOf(tagById(emptyTree, "history-base-current"))).toMatch(/^Automatic base: the empty tree/);
    expect(tooltipOf(tagById(index, "history-base-current"))).toBe("Automatic base: the staged content; the comparison starts from the index");
    expect(index).toContain("Automatic: index");
    expect(tooltipOf(tagById(render(), "history-base-current"))).toMatch(/^Automatic base: the parent of the earliest selected commit, shown once/);
  });

  it("says no automatic base exists while the selection has several earliest commits", () => {
    const html = render({ selectedOids: [MIDDLE, SIDE], comparison: { kind: "needsBase", minimumOids: [MIDDLE, SIDE] } });

    expect(tooltipOf(tagById(html, "history-base-current"))).toBe("Automatic base: none, as the selection has several earliest commits; pin a base");
  });

  it("names the active repository, and says how to open one when there is none", () => {
    expect(tooltipOf(tagById(render(), "history-repository"))).toBe("Repository whose history is shown: differ");
    expect(tooltipOf(tagById(render({}, { repositories: [], activeRepositoryId: null }), "history-repository"))).toMatch(/^No Git repository is open/);
  });

  it("shows each repository's path as its option's tooltip", () => {
    expect(render()).toContain('<option value="repo-1" title="/work/differ" selected>differ</option>');
  });

  it("selects a Choose… placeholder and asks for a choice while repositories are offered but none is shown", () => {
    const repositories = [
      { id: "repo-1", name: "alpha", path: "/work/alpha" },
      { id: "repo-2", name: "group/beta", path: "/work/group/beta" },
    ];

    const html = render({ history: null }, { repositories, activeRepositoryId: null, visibleOids: [] });

    expect(html).toContain('<option value="" selected>Choose…</option><option value="repo-1" title="/work/alpha">alpha</option><option value="repo-2" title="/work/group/beta">group/beta</option>');
    expect(tooltipOf(tagById(html, "history-repository"))).toBe("Choose the repository whose history to show");
    expect(tooltipOf(tagById(html, "history-status"))).toBe("Choose a repository to show its history");
    expect(html).not.toContain("No commits match the filters");
    expect(publicState(html).repositoryId).toBeNull();
  });

  it("counts the selection and the selected commits the filters hide", () => {
    const html = render({ selectedOids: [MERGE, MIDDLE] }, { hiddenSelectedCount: 1 });

    expect(tooltipOf(tagById(html, "history-selection-count"))).toMatch(/^2 commits selected\. Click selects one commit/);
    expect(tooltipOf(tagById(html, "history-hidden-selected"))).toMatch(/^1 selected commit hidden by the search or branch filter/);
  });

  it("gives the status line its full text, without markup", () => {
    const html = render({ selectedOids: [MIDDLE, SIDE], comparison: { kind: "needsBase", minimumOids: [MIDDLE, SIDE] } });

    expect(tooltipOf(tagById(html, "history-status"))).toBe(`The selection has several earliest commits (${MIDDLE.slice(0, 8)}, ${SIDE.slice(0, 8)}); pin a base to compare`);
    expect(tooltipOf(tagById(render({ error: { operation: "load", message: "a <b> & \"c\"" } }), "history-status"))).toBe('Could not load history: a <b> & "c"');
  });

  it("names the chosen parent of a merge in full", () => {
    const comparison = readyWith({ orderedOids: [MERGE] });
    const html = render({ selectedOids: [MERGE], mainlines: [{ oid: MERGE, parentNumber: 2 }], comparison });
    const select = /<select class="mainline-select"[^>]*>/.exec(html)![0];

    expect(tooltipOf(select)).toBe(`Merge ${MERGE.slice(0, 8)} is compared against parent 2: ${SIDE} Side work`);
    expect(html).toContain(`<li data-oid="${MERGE}" data-tooltip="${MERGE} Merge side">`);
  });
});
