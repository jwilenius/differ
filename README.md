# jw-differ

[![Visual Studio Marketplace version](https://vsmarketplacebadges.dev/version-short/jwilenius.jw-differ.svg)](https://marketplace.visualstudio.com/items?itemName=jwilenius.jw-differ)
[![Visual Studio Marketplace installs](https://vsmarketplacebadges.dev/installs-short/jwilenius.jw-differ.svg)](https://marketplace.visualstudio.com/items?itemName=jwilenius.jw-differ)

IntelliJ-style Git commit diff viewer and three-way merge conflict resolver for VS Code.

> [!NOTE]
> This was 100% vibe-coded, but the vibes were heavily curated; Claude on a leash.

_jw-differ is short for "just-working-differ" or "jim-wilenius-differ"; take your pick._

Two workflows: review the combined changes of any set of commits, and resolve merge conflicts.

Both also open from VS Code's [Source Control](#uncommitted-changes-in-source-control) view: each changed or conflicted file gets a jw-differ icon.

> [!NOTE]
> **Color themes and syntax highlighting.** Locally, jw-differ's views use the active color theme and the grammars of
> your installed extensions. In a remote window (SSH, WSL, containers) jw-differ runs on the remote, but VS Code runs
> color themes and grammar-only extensions in the local window, so jw-differ cannot see them. jw-differ therefore
> ships copies of VS Code's default themes and of the grammars of its built-in grammar-only language extensions:
>
> - A color theme jw-differ cannot see falls back to VS Code's default theme of the same kind (light, dark or high
>   contrast), with one notice per theme.
> - A language with no grammar on the remote uses the bundled grammar. Language extensions with code run on the
>   remote, so their grammars are used. Locally the bundled grammars are not used: a language VS Code has no enabled
>   grammar for stays uncolored, as in the editor.
> - Output → **jw-differ History** logs each theme replaced by a default and each language that had no grammar.

## Git commit history and diff viewing

Select any subset of commits (including non-adjacent ones) and see exactly what those commits change, with nothing from the commits in between.
Double-click a file to open its diff in jw-differ's [side-by-side diff view](#the-diff-view), or in VS Code's diff editor when `jwDiffer.historyDiffViewer` is `native`.

![jw-differ Git History panel with Staged changes and Unstaged changes rows above HEAD and the Select branch button next to the branch filter, below an open two-way diff of src/inventory.ts](docs/images/history-view.png)

_Git History panel: uncommitted-change rows above HEAD, commit table, changed files, replay order and details; the selected commit's diff open above._

![Git History panel with two commits from different branches selected and a pinned base, the Staged changes and Unstaged changes rows above HEAD left unselected, below the diff of src/inventory.ts against that selection](docs/images/history-multi-select.png)

_Multi-commit selection: two non-adjacent commits on different branches, Ctrl+clicked, replayed onto a pinned base; the diff shows only their changes, nothing from the commits between them._

### Opening it

<img src="docs/images/history-button-explorer.png" width="301" alt="The jw-differ history button in the Explorer's folder header"> <img src="docs/images/history-button-scm.png" width="301" alt="The jw-differ history button in Source Control's Changes header">

_The jw-differ history button in the Explorer's folder header (left) and Source Control's **Changes** header (right)._

- Click the jw-differ button (two panes joined by a ribbon) in the Explorer's folder header or the Source Control header (Git repositories), run **jw-differ: Open Git History**, or open the **jw-differ** tab in the bottom panel.
  **jw-differ: Refresh Git History** (also the ↻ button in the view title, and the ↻ button next to **Open…** in the panel toolbar) reloads commits and refs.
  They also reload by themselves when HEAD has moved, as after a commit or checkout elsewhere, the next time the uncommitted-change rows refresh.
- The header buttons open the bottom panel and leave the side bar alone: it keeps showing the Explorer or Source Control.
  jw-differ adds no Activity Bar icon.
  Like other buttons in a section header (the Explorer's folder, or Source Control's **Changes** on newer VS Code), they show while the pointer is over the side bar unless `workbench.view.alwaysShowHeaderActions` is on.
- The repository picker lists the repositories of the active editor and the workspace folders, and every repository found in a workspace folder or up to `jwDiffer.repositoryScanDepth` levels below it.
  The default depth is 2.
  The scan reads only directory entries, counts a directory as a repository when it holds a `.git` directory, file or link, and skips dot directories, symbolic links and folders named in `jwDiffer.repositoryScanExclude`.
  That setting lists `node_modules` by default.
  Repositories below a workspace folder show their path relative to it, prefixed with the folder's name in a multi-root workspace, where a repository at the folder itself shows just that name.
  The list is sorted alphabetically.
  If two repositories found by the scan would get the same label, as when two workspace folders share a name, their labels start with parent folder names until they differ, such as `work/app/api` and `home/app/api`.
  Hover over an entry to see its full path.
  If the active editor or a workspace folder is inside a repository, jw-differ opens that repository.
  Otherwise the picker shows **Choose…**, and jw-differ loads no history until you pick a repository.
  The list updates when workspace folders or either scan setting change and on refresh, and **Open…** adds any local repository folder.
  Each repository keeps its own selection and base for the session.
- The status bar shows `<repository>: N selected · base …`, with the repository named as in the picker, and reopens the panel when it is hidden.
  Hiding and reopening the panel keeps the selection, base and filters.

### Selecting commits

Layout follows IntelliJ's Git Log: commit table (subject, branch/tag labels, author, date, hash) on the left; changed files, replay order and commit details on the right.
In a narrow panel the subject keeps room for about 20 characters and the 8-character short hash is never cut: the author, then the date, are cut short with an ellipsis and then hidden; hovering a cell shows its full value.
Each row's subject starts with a dot: filled for a commit, a hollow ring for a merge, a dashed ring for uncommitted changes; hovering it names the commit's parents, or on an uncommitted-change row says the changes sit on top of HEAD.

| Gesture                         | Effect                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Click                           | Select only that commit                                                                                       |
| Ctrl/Cmd+click                  | Add or remove one commit                                                                                      |
| Shift+click                     | Select the shown range from the last clicked commit                                                           |
| Ctrl/Cmd+Shift+click            | Add that range to the selection                                                                               |
| `↑` / `↓`                       | Move focus; details update when you pause                                                                     |
| Shift+`↑` / Shift+`↓`, Space    | Extend the selection / toggle the focused commit                                                              |
| **Clear**                       | Deselect everything                                                                                           |
| Double-click or `Enter` on file | Open its diff (base ↔ result) in the editor                                                                   |
| Right-click on file             | **Copy Path** copies its absolute path, and **Copy Relative Path** copies its path relative to the repository |

- **Search** filters by subject or hash (literal, case-insensitive); the branch filter shows commits reachable from that branch.
  Filtering never changes the selection: selected commits it hides are counted next to the selection.
- The branch filter starts on **Checked out branch** (each worktree's own, named in the option), which follows HEAD on every load and refresh: a new commit, or checking out another branch, moves it along.
  While HEAD is detached it shows HEAD's commit history, labeled **Checked out (detached HEAD)**; while HEAD is older than the loaded commits it shows all branches.
  A branch you pick, or **All branches**, is kept per repository for the session and follows that branch as it moves; if the branch is deleted or no longer loaded, it shows all branches.
  Pick **Checked out branch** to follow HEAD again.
- Click the branch filter (or focus it and press `Enter`, `Space` or `Alt`+`↓`, or just start typing) and type to narrow the list: a branch matches when it contains the typed letters in order, ignoring case; they need not be adjacent (`fjl` finds `feature/JIRA-1-cache-login`).
  Matched letters are highlighted; the list keeps its order.
  `↑`/`↓` move, `Enter` or a click picks, `Escape` or a click elsewhere closes it, drops the typed text and shows the chosen branch again.
- The funnel button next to the branch filter (**Show local branches only**) leaves remote branches out of the list; **All branches**, **Checked out branch** and typed narrowing still apply.
  It changes the list only, never the shown history: **All branches** still means every branch, and a remote branch already picked stays picked until you pick another; the list then opens with no entry highlighted, so `Enter` just closes it.
  The button stays on across refreshes, repositories and hiding the panel; it starts off.
- The table shows 200 commits at a time; **Load more** adds 200.
- The panel loads at most `jwDiffer.historyMaxCommits` commits (default 20,000, minimum 100): the newest ones by commit date across local and remote branches, tags and a detached HEAD; the table then lists them in date order rather than topological order.
  When older history is left out, the status line and the end of the table say "Showing the newest 20,000 commits".
  Changing the setting reloads the panel.
  Larger values make loading and searching slower and use more of the extension host's memory.
- **Select branch** (the branch icon next to the funnel) selects the commits of the filtered branch that are not on the default branch (`origin/HEAD`, else `main`, else `master`).
  The filtered branch is the checked-out one unless you picked another.
  When that branch is checked out, the uncommitted-change rows are selected too.
  On the default branch itself it selects the commits not yet pushed to its upstream.
  Without an upstream or a default branch the button is disabled, and its tooltip says why.
  It replaces the selection and leaves the base as it is.
  Branch commits older than the loaded history are not selected; a message says how many.

### Uncommitted changes

![Git History panel with the Staged changes and Unstaged changes rows selected and replayed on HEAD, below the diff of src/inventory.ts from HEAD to the file on disk](docs/images/history-working-changes.png)

_**Staged changes** and **Unstaged changes** selected together replay on HEAD, Staged first; the diff compares HEAD's `src/inventory.ts` with the file on disk, and the untracked `src/pricing.ts` is listed as added._

- Up to two rows above HEAD show uncommitted changes, each with its file count: **Unstaged changes** (files on disk ↔ index) on top, then **Staged changes** (index ↔ HEAD).
- A row shows only while it has changes, and only while the branch filter shows all branches or the checked-out branch.
- Unstaged changes include untracked files unless `status.showUntrackedFiles` is `no`.
  Clean filters (Git LFS, line-ending conversion) apply as in `git status`.
- Only saved files count; unsaved editor text is not included.
- The rows refresh when the index changes (staging, committing, checkout), when a file is saved, when the window regains focus and when the panel is shown.
  Nothing is read while the panel is hidden.
  Each refresh first reads HEAD; when it has moved since the history loaded, the whole history reloads instead.
  A selected comparison that includes them is computed again only when their content changed.
- Select them like commits: alone, together, or with any commits.
  They always replay last, Staged before Unstaged, on top of the selected commits.
  Selected commits that are not on HEAD can make them conflict; replay then stops as it does for commits.
- During a merge, conflicted files take the HEAD version (stage 2) from the index; the Unstaged row shows how many.
- Submodule content changes are left out; a submodule stays at the commit the index records.
- At most 5,000 changed paths are counted and compared; the count then reads `5,000+ files` and the row's tooltip says so.
  A comparison that includes Unstaged changes is then incomplete: the Changed files pane heads its list with "Incomplete: only the first 5,000 changed files are compared".
  Staged changes are always compared in full, from the whole index.

### Comparison base

Example history, newest at the top:

```text
C10
C9
C8
...
C1
origin/main
```

- Select C8 and C9: the base is C7, the commit just below the oldest selected one.
  The left side is the files at C7, so it includes C1 to C7; the right side is C9's files.
  The diff shows only what C8 and C9 changed, and nothing from C10.
- Select C7 and C9: the base is C6.
  The right side is C6 plus the changes of C7 and C9, without C8, so the diff shows C7 and C9 but not C8.
- If C9 changes lines that C8 also changed, C9 may not apply without C8.
  Replay then stops at C9 and lists the conflicting files, and no diff is shown; add C8 to the selection.
- To compare against something else, such as `origin/main`, type it in the **Base:** row's "Commit, branch or tag" box and press **Pin**.

The rules:

- **Automatic** (default): the parent of the earliest selected commit, or the empty tree when that is the root commit.
  The ancestry decides "earliest", not table order or dates.
  The toolbar shows the resolved hash and subject.
- When the selection has several earliest commits that are not ancestors of each other (for example commits on two branches), jw-differ asks for a base: type a commit, branch or tag and press **Pin**.
  A pinned ref is resolved once and stays on that commit even if the branch later moves; **Automatic** unpins it.
- A selected merge commit gets a parent selector in the replay list (default: first parent).
  Its changes are taken relative to that parent, and the choice also moves the Automatic base when the merge is the earliest commit.

### What is compared

- jw-differ replays only the selected commits' own changes (each against its parent) onto the base, oldest first, in Git's topological order.
  The replay order is listed in the panel.
- The file list shows the net change from base to result: additions, deletions, modifications, renames, mode changes, binary files and submodules.
  Changes that cancel out disappear; if everything cancels, the panel says so.
- The file shown in the diff view is marked in the list with the selection color and a bar on its left, and the mark follows F7 / Shift+F7 to the next or previous file, scrolling it into view.
  Closing the diff tab, or a selection that no longer lists the file, clears the mark and the row's focus.
- If a selected commit depends on a commit you left out and cannot be applied, replay stops at that commit and lists the conflicting paths.
  No partial result is shown; change the selection or base and it retries.
- Opened diffs are snapshots: changing the selection later does not alter a diff that is already open.

### Highlighting selected changes in editors

The highlight button marks, in every visible text editor, the lines that the selected commits or uncommitted changes changed in that file.
The button is after ↻ in the panel toolbar, and it cycles through three modes: **Off**, **Gutter**, and **Gutter + text**, then **Off** again.
The command **jw-differ: Cycle Highlight of Selected Changes** does the same.
The button's tooltip names the current mode and what the next click does.
VS Code remembers the mode across sessions, and it starts at **Off**.

- **Off** draws no marks.
- **Gutter** draws a thin bar at the left edge of each changed line's text and a mark in the overview ruler, and it leaves the rest of the line unmarked.
- **Gutter + text** draws the bars and ruler marks, plus a faint background on each changed line and a thin line where lines were removed.

Each mark has one of two colors:

- A line that the working file still has as the selection left it gets a blue bar and ruler mark, and in **Gutter + text** a faint blue background.
- A line that the selection changed and that has been edited since gets yellow marks instead.
  jw-differ marks the line that replaced it at the same offset in the edited block, or the last line of that block if the block got shorter.
- A deletion gets a small blue wedge at the left edge of the text, on the top edge of the line after the removed lines or, at the end of the file, on the bottom edge of the last line.
  In **Gutter + text**, a thin blue line also runs along that edge.
  The deletion marks are yellow if lines were inserted there since, and yellow deletion marks also show selected lines that were deleted since.

The bars and wedges are in the text area, so the margin left of the text stays free for breakpoints and source control's change bars.
Clicking left of a marked line's number sets a breakpoint, as on any other line.
The bars and wedges take their colors from the [theme colors](#customizing-colors) `jwDiffer.selectedChangeBar` and `jwDiffer.selectedChangeEditedBar`.

The highlights have these limits:

- The bar is 3 pixels wide and lies under the first 3 pixels of a character in the line's first column, without moving the text.
- The bars and wedges scroll out of view with the text when you scroll the editor sideways, while the ruler marks stay.
- jw-differ compares the result version from the panel's comparison with the editor's current text, including unsaved edits, and maps the marks again 300 ms after you stop typing.
- The highlights follow the selection, the active repository and the open editors, and clear when nothing is selected, the comparison fails, or replay stops at a commit that does not apply.
  While a new comparison runs, the previous highlights stay until it finishes.
- jw-differ reads each file's two versions once per comparison, when an editor first shows the file, from the snapshot the panel already compared.
  Typing reruns only the line diff between the result version and the editor's text in memory, and runs no Git command.
- Files without text to compare, such as binary files, and files the selection deleted get no highlights.
  Symbolic links and Git Large File Storage (LFS) files get none either, because Git stores a link's target path or an LFS pointer instead of the text the editor shows.
- An incomplete comparison leaves out the unstaged files past its first 5,000 changed paths, as [Uncommitted changes](#uncommitted-changes) describes, and those files get no highlights.

### The diff view

Files open in an IntelliJ-style side-by-side diff rather than VS Code's padded one:

![Two-way diff of src/inventory.ts with added, modified and changed-word highlights and an overview ruler at the right edge](docs/images/diff-view.png)

_One commit's changes to `src/inventory.ts`: added lines green, modified lines blue with changed words darker._

- No filler rows.
  Each side shows only its own lines; inserted lines are one green block on the new side and a thin line between the rows of the old side, joined by a curved band.
  Deleted lines are gray, modified lines blue with the changed words in a darker shade (turn that off with `jwDiffer.wordLevelHighlighting`, see [Settings](#settings)).
- Both panes scroll together, keeping corresponding blocks level; F7 / Shift+F7, or the ↓/↑ toolbar buttons, jump between differences, and the difference jumped to is outlined in the focus color on both sides, with its band, as the current one.
  The toolbar numbers it: `2 / 7 differences` (`– / 7` after a re-render, such as a color theme change, or when the same comparison is reopened at its saved scroll position, until the next jump).
- The overview ruler at the right edge marks every difference of the whole file in the editor's overview ruler color for its kind (added, deleted or modified), the current one outlined, with a shaded box over the part on screen; click it to jump there or drag the box to scroll.
- F7 at the last difference shows "Press F7 again to go to the next file"; pressing F7 again within 2.5 s opens the next file of the panel's **Changed files** list (same comparison) at its first difference.
  Shift+F7 at the first difference does the same toward the previous file, landing on its last difference.
  While the files are read, the hint says "Opening the next file…" / "Opening the previous file…".
  Files with no text difference to show (binary, too large, not UTF-8, rename- or mode-only) are skipped; with no file left to open that way, or behind twenty too-large or non-UTF-8 files in a row, the hint says "No more files" / "No previous files", and the diff no longer offers that direction, even after a color theme change redraws it.
  The `↑`/`↓` buttons stay within the file, and the built-in diff editor keeps VS Code's own F7.
  Once the comparison has changed, as after another selection, stepping to another file says so instead; open the file again from the updated list.
- `Ctrl+F` (`Cmd+F`) opens VS Code's find widget over both sides, off-screen lines included (not the line numbers); `Enter` / `Shift+Enter` go to the next / previous match, `Escape` closes it and returns the keys to the diff.
- **Wrap lines**, the checkbox left of the difference count, wraps long lines to the pane width on both sides instead of scrolling sideways; it is off by default.
  Corresponding rows stay level (the shorter one is padded to the taller), and the line number sits on a line's first row.
  The choice is kept for the other files opened in the same tab with F7 / Shift+F7 or from the panel; a new diff tab starts unwrapped.
- F4 opens the file from your working tree, editable in a tab of its own, with the cursor at the current difference (or the top visible line once that is scrolled away).
  The line follows later commits and unsaved edits to wherever it is now, or the nearest line if it is gone.
  A file deleted on the right side, or since deleted or renamed in the working tree, gets a short message instead.
  F4 elsewhere in VS Code is unchanged.
- Right-click a line number on the right side and choose **Copy Path with Line Number** to copy the file's absolute path and that number, such as `/home/ada/project/src/inventory.cpp:841`.
  The number is the one the right side shows, which can differ from the line's number in your working tree when the right side is a commit or the index.
  A file deleted on the right side gets a short message instead.
- Syntax coloring uses the grammars of your installed VS Code extensions and the active color theme (including `editor.tokenColorCustomizations` → `textMateRules`), and follows theme changes.
  Semantic coloring from language servers is not applied, so some identifiers can differ slightly from the editor.
  Files over 500 000 characters, or that take more than about 2 seconds to color, are shown partly or wholly uncolored.
  Remote windows: see the note on color themes and syntax highlighting at the top.
- jw-differ's diff view reuses one tab: opening another file replaces the one shown.
- **Open in VS Code diff** shows the same comparison in the built-in diff editor.
  Set `jwDiffer.historyDiffViewer` to `native` to always use it for files opened from the Git History panel.

### Limits

- Read-only: no checkout, staging, commits, ref changes or hooks; the contents of the working tree and index are never changed.
  Replay runs in a private temporary repository that borrows the source's objects and is deleted afterwards.
  Uncommitted changes are read through private copies of the index, without Git's optional index refresh, so the index is never locked or rewritten.
  Side effects are limited to file timestamps, clean-filter caches and whatever custom clean filters do, never what Git or VS Code Source Control shows:
  - Git refreshes the modification time of existing object files and packs under `.git/objects` that it would otherwise write again, both when replaying selected commits and when hashing changed working files.
    Content and the list of files stay the same; `git gc` may only keep unreachable objects up to about two weeks longer.
  - With split index (`core.splitIndex`), each read of the index refreshes the modification time of the `.git/sharedindex.*` file, as plain `git status` does.
  - Clean filters run as in `git status` or `git add`, so a filter such as Git LFS may store files in its own cache under `.git`, and custom filters run their own code.
  - No index, ref, config, hook or working file is ever written, so Git in a terminal and VS Code Source Control see no difference.
- Local repositories only; no network fetches.
  Shallow clones load, but a comparison that needs history beyond the shallow boundary fails until you deepen the clone with Git.
- Files that are binary, not valid UTF-8, or over 16 MiB open as an explanation (type, size, mode) rather than a text diff.
  History beyond `jwDiffer.historyMaxCommits` is not loaded, so it cannot be selected or searched; a history whose commit list exceeds 64 MiB of Git output still fails to load.

## Uncommitted changes in Source Control

Each file in Source Control's **Changes**, **Staged Changes** and **Merge Changes** gets a jw-differ icon next to Git's own; it is also in the file's right-click menu.

<img src="docs/images/scm-change-icon.png" width="348" alt="Source Control with Merge, Staged and unstaged Changes; the pointer rests on the jw-differ icon of src/inventory.ts under Changes, with the tooltip Open Changes in jw-differ"> <img src="docs/images/scm-merge-icon.png" width="348" alt="Source Control mid-merge; the pointer rests on the jw-differ icon of the conflicted src/pricing.ts under Merge Changes, with the tooltip Resolve Conflict in jw-differ">

_The jw-differ icon on a changed file (left) and on a merge-conflict file (right)._

| Group                      | Icon                         | Opens                                                       |
| -------------------------- | ---------------------------- | ----------------------------------------------------------- |
| Changes, Untracked Changes | jw-differ (panes and ribbon) | **Open Changes in jw-differ**: Index ↔ Working Tree         |
| Staged Changes             | jw-differ (panes and ribbon) | **Open Staged Changes in jw-differ**: HEAD ↔ Index          |
| Merge Changes              | jw-differ (panes and ribbon) | **Resolve Conflict in jw-differ**: the three-way merge view |

- The diff opens in the same tab and view as the history's diffs (F7, F4, find, **Open in VS Code diff**).
  It is a snapshot: later edits, staging or saves need another click.
- Untracked and added files compare against an empty side, deleted files against one.
  A staged rename compares the old path's HEAD version with the new path.
  A file with unsaved edits shows the editor's text.
  While only conflict stages are in the index, Changes compares against HEAD.
  Line endings are compared as LF, so a CRLF checkout (`core.autocrlf`) shows only real edits.
- Binary, non-UTF-8, over-16-MiB, submodule and directory changes open in VS Code's diff instead, with a short note.
- Multi-selection: the icon and menu open one diff, the clicked file's, or, when the clicked file is part of the selection, the first selected file in the clicked file's group, as VS Code passes the selection without saying which file was clicked.
- **jw-differ: Open Changes in jw-differ** in the Command Palette opens the active file's unstaged change.
- jw-differ cannot replace VS Code's own click on a change: the Git extension opens its built-in diff or merge editor, and VS Code offers extensions no supported way to take over Source Control diffs.

## Merge conflict resolution

IntelliJ's merge dialog: your branch on the left, the editable result in the middle, the incoming version on the right, joined by connector ribbons.

![Three-pane merge view of src/inventory.ts with connector ribbons, gutter buttons and an overview ruler at the right edge](docs/images/merge-view.png)

_`src/inventory.ts` mid-merge: `main` left, result middle, `feature/sku` right; 7 changes, 4 conflicts._

### Opening it

- **jw-differ: Resolve Conflicts** lists the conflicted (unmerged) files of every repository holding a workspace folder or the active editor; pick one to open it.
  Only text conflicts are listed: both sides present, every stage a regular file.
  Modify/delete, symbolic-link and submodule conflicts are left to git.
- Every stage must be UTF-8 text without NUL bytes.
  A binary or non-UTF-8 (e.g. Latin-1) conflict is still listed, but opens a page saying why it cannot be merged rather than corrupting its characters.
  A UTF-8 byte order mark is dropped from the stages and merged on its own (a side that added or removed it wins).
  Apply writes it once: VS Code saves the mark of a file opened with one; otherwise, as after a conflict on line 1, the mark leads the written text.
- **jw-differ: Open Three-Way Merge View**, or the merge button in the title bar of a file with conflict markers, opens the active file.
- **Resolve Conflict in jw-differ** in the right-click menu of a conflicted file opens that file: in the Explorer, on an editor tab, and in Source Control's Merge Changes, where it is also an icon on each file.
  The Explorer and tab entries track the files the picker lists (including their paths through a workspace folder opened via a symbolic link); the list refreshes on activation, on window focus, on workspace folder changes, when the Git index of a repository it covers changes (including an index outside the workspace folder: a linked worktree's, a submodule's, or that of a repository above the folder), and when a merge view closes.
  The Source Control entry shows on every file under Merge Changes, as VS Code gives that menu no file path to test; on a conflict jw-differ cannot merge, such as a deleted side, a symbolic link or a binary file, it says why.

![jw-differ: Resolve Conflicts QuickPick listing README.md and src/inventory.ts](docs/images/resolve-conflicts-picker.png)

_**jw-differ: Resolve Conflicts** lists the conflicted files._

### Panes

| Pane       | Content                                                  | Source                    |
| ---------- | -------------------------------------------------------- | ------------------------- |
| **Left**   | Your branch's version                                    | git stage 2 (`:2:<path>`) |
| **Middle** | The result, starting as the common ancestor (no markers) | git stage 1 (`:1:<path>`) |
| **Right**  | The incoming version                                     | git stage 3 (`:3:<path>`) |

- Add/add conflicts have no stage 1; the result starts empty.
- During a **rebase** git's sides are reversed; the toolbar warns.
- The result lives in the view until **Apply**; the file on disk is untouched until then.
  Apply refuses to write a file that has become a symbolic link.
  The check runs just before VS Code saves the file, not atomically with it: a link another process puts in place in between is followed, as VS Code's save always does.

### Changes and conflicts

Each side is diffed against the base.
A **change** is a block only one side touched; a **conflict** is a block both sides touched differently.
The toolbar reports `N changes. M conflicts.`, then `All changes have been processed.`

| Color | Meaning                                      |
| ----- | -------------------------------------------- |
| Red   | Conflict: both sides changed the block       |
| Blue  | Modified: the side changed base lines        |
| Green | Added: the side has lines the base lacks     |
| Gray  | Deleted: the base has lines the side lacks   |
| None  | Unchanged, or that side is already processed |

Lines get a soft tint; gutters, ribbons and changed words a stronger shade.
Light and high-contrast themes have their own palettes; all of them can be changed (see [Customizing colors](#customizing-colors)).

The overview ruler at the right edge marks every unprocessed change and conflict of the whole result in the editor's overview ruler colors (conflicts in its error color), the current one outlined, with a shaded box over the part on screen; click it to jump there or drag the box to scroll.

![The same merge view in the Light Modern theme](docs/images/merge-view-light.png)

_The same merge under Light Modern (named Default Light Modern in older VS Code releases)._

### Resolving

- **»** / **«** in a side's gutter applies that side's block to the result; **×** ignores it.
  Each side of a block is decided separately: applying both sides of a conflict keeps both, in the order they were applied.
- **Apply non-conflicting changes:** (toolbar) applies every pending non-conflicting change from the left, the right, or both.
- **Accept Left** / **Accept Right** (footer) replaces the whole result with that side's version, discarding edits.
- **Apply** writes the result to the file and saves it; when every block is resolved it also stages the file (`git add`).
  Unresolved blocks ask for confirmation first.
  **Cancel** discards the view's edits, after confirmation if there are any.

![Merge view partway through resolving, with an edited result line](docs/images/merge-view-resolving.png)

_Partway through: the first conflict takes both sides, the left's `console.debug` is applied, the right's `findItem` change ignored, result line 26 edited; 5 changes, 3 conflicts left._

### Editing the result

| Key                                                                                                | Effect                                                                     |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Any text                                                                                           | Edits that result line (debounced 400 ms)                                  |
| `Enter`                                                                                            | Splits the line, replacing any selected text                               |
| `Backspace` at col 0                                                                               | Joins onto the line above                                                  |
| `↑` / `↓`                                                                                          | Moves between result lines, keeping the column                             |
| `Shift+↑` / `Shift+↓`                                                                              | Extends the selection to the line above / below                            |
| Text, `Backspace`, `Delete`, `Enter` over a multi-line selection                                   | Replaces it, as one undo step                                              |
| IME composition over a multi-line selection                                                        | Removes it as one undo step, then composes there                           |
| `Ctrl+X` (`Cmd+X`), `Shift+Delete` over a multi-line selection                                     | Cuts it, as one undo step                                                  |
| Paste (`Ctrl+V`, `Cmd+V`, `Shift+Insert`) of text with line breaks, or over a multi-line selection | Pastes the text as result lines, replacing any selection, as one undo step |
| Dropping text with line breaks onto a result line                                                  | Inserts it as result lines at the drop point, as one undo step             |
| `F7` / `Shift+F7`                                                                                  | Next / previous unresolved block (also ↓/↑ icons)                          |
| `Ctrl+F` (`Cmd+F`)                                                                                 | Finds text in all panes (VS Code's find widget)                            |
| `Ctrl+Z` (`Cmd+Z`)                                                                                 | Undoes the last edit or resolving action                                   |
| `Ctrl+Shift+Z` (`Cmd+Shift+Z`), `Ctrl+Y`                                                           | Redoes it                                                                  |

Undo and redo redraw the page with the caret where the step changed the result; a step that left the result as it was, such as undoing an ignore, leaves no caret.

`Ctrl+Z` / `Ctrl+Shift+Z` (`Cmd` on macOS) and Undo and Redo from the Command Palette always work in the merge view.
Edit → Undo and Redo from the menu bar work only with the native title bar (`"window.titleBarStyle": "native"`); each drawn page gives the webview one hidden step of each, so they reach the merge's history on a freshly drawn page too.
With the custom title bar, VS Code moves focus to the menu bar before running the command, so it never reaches the merge view; no stable extension API can route it (verified in VS Code 1.90 and 1.146).

Scrolling is synchronized across the three panes, aligned on the blocks.

## Settings

| Setting                          | Default            | Effect                                                                                                                                                       |
| -------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `jwDiffer.historyDiffViewer`     | `intellij`         | Viewer for text files opened from the Git History panel: `intellij` is jw-differ's [diff view](#the-diff-view), `native` is VS Code's built-in diff editor   |
| `jwDiffer.historyMaxCommits`     | `20000`            | Most commits the Git History panel loads, minimum 100; see [Selecting commits](#selecting-commits)                                                           |
| `jwDiffer.repositoryScanDepth`   | `2`                | Folder levels below each workspace folder that the repository picker searches, from 0 to 5, where 0 searches only the workspace folder itself                |
| `jwDiffer.repositoryScanExclude` | `["node_modules"]` | Folder names, matched exactly at any depth, that the repository picker's search skips, in addition to the dot directories and symbolic links it always skips |
| `jwDiffer.wordLevelHighlighting` | `true`             | Highlights the changed words inside modified lines, in the two-way diff and the merge view; applies to views drawn after the change                          |

Change colors are theme colors, not settings: see [Customizing colors](#customizing-colors).

## Customizing colors

The change colors of the two-way diff, the merge view and the [selected change highlights](#highlighting-selected-changes-in-editors) are theme colors: each has a default per theme kind, and `workbench.colorCustomizations` in `settings.json` overrides them for every theme or, under `"[Theme Name]"`, for one theme.
Open views repaint when the setting changes.
Color themes can set the same ids in their `colors`.

| Id                                           | Paints                                                                    | Dark        | Light       | High contrast |
| -------------------------------------------- | ------------------------------------------------------------------------- | ----------- | ----------- | ------------- |
| `jwDiffer.diffAddedBackground`               | Two-way diff: added lines (green), their line numbers and ribbons         | `#2f4337`   | `#e3f3e6`   | `#1b3323`     |
| `jwDiffer.diffDeletedBackground`             | Two-way diff: deleted lines (gray), their line numbers and ribbons        | `#484a4a`   | `#ebebeb`   | `#3a3a3a`     |
| `jwDiffer.diffModifiedBackground`            | Two-way diff: modified lines (blue), their line numbers and ribbons       | `#28323d`   | `#e6eefb`   | `#1b2a3d`     |
| `jwDiffer.diffModifiedWordBackground`        | Two-way diff: changed words inside modified lines                         | `#3e546e`   | `#c5d7f5`   | `#2e5788`     |
| `jwDiffer.mergeConflictBackground`           | Merge: conflict lines (red)                                               | `#241f1f`   | `#fff0ec`   | `#3d2421`     |
| `jwDiffer.mergeConflictStrongBackground`     | Merge: a conflict's gutters, result line numbers, ribbons and words       | `#312623`   | `#fbd4ca`   | `#6b3a33`     |
| `jwDiffer.mergeAddedBackground`              | Merge: added lines (green)                                                | `#25322a`   | `#e3f3e6`   | `#1b3323`     |
| `jwDiffer.mergeAddedStrongBackground`        | Merge: an added block's gutters, result line numbers and ribbons          | `#25322a`   | `#c9e8cf`   | `#2b5537`     |
| `jwDiffer.mergeDeletedBackground`            | Merge: deleted lines (gray)                                               | `#363737`   | `#ebebeb`   | `#3a3a3a`     |
| `jwDiffer.mergeDeletedStrongBackground`      | Merge: a deleted block's gutters, result line numbers and ribbons         | `#363737`   | `#d6d6d6`   | `#555555`     |
| `jwDiffer.mergeModifiedBackground`           | Merge: modified lines (blue)                                              | `#222930`   | `#edf3fd`   | `#1b2a3d`     |
| `jwDiffer.mergeModifiedStrongBackground`     | Merge: a modified block's gutters, result line numbers, ribbons and words | `#2f3d50`   | `#c5d7f5`   | `#2e5788`     |
| `jwDiffer.selectedChangeBackground`          | Editors, Gutter + text: lines the selected changes made, unchanged since  | `#3794ff1f` | `#0066bf14` | `#3794ff33`   |
| `jwDiffer.selectedChangeBar`                 | Editors: bars and deletion wedges of those lines                          | `#3794ff`   | `#0066bf`   | `#3794ff`     |
| `jwDiffer.selectedChangeOverviewRuler`       | Editors: ruler marks and Gutter + text deletion lines of those lines      | `#3794ffb3` | `#0066bfb3` | `#3794ff`     |
| `jwDiffer.selectedChangeEditedBackground`    | Editors, Gutter + text: lines the selected changes made, edited since     | `#cca7001f` | `#bf88001a` | `#ffd70033`   |
| `jwDiffer.selectedChangeEditedBar`           | Editors: bars and deletion wedges of the edited lines                     | `#cca700`   | `#bf8800`   | `#ffd700`     |
| `jwDiffer.selectedChangeEditedOverviewRuler` | Editors: ruler marks and Gutter + text deletion lines of the edited lines | `#cca700b3` | `#bf8800b3` | `#ffd700`     |

High contrast light themes use the light defaults.
Values are hex colors (`#RRGGBB`, or `#RRGGBBAA` with an alpha channel).
Use opaque colors for the two-way diff and merge view colors: the gutters and line numbers stay in place while the code scrolls sideways beneath them, so a translucent value (`#RRGGBBAA`) lets that code show through and tints the line numbers twice.
Use translucent backgrounds for the selected change colors, because VS Code recommends translucent decoration backgrounds so that other editor decorations, such as find matches, stay visible.

```jsonc
// settings.json
"workbench.colorCustomizations": {
  // Every theme: added lines in the two-way diff.
  "jwDiffer.diffAddedBackground": "#2e5a3a",
  // Light Modern only, winning over the entry above: a light green, stronger merge-conflict reds.
  "[Light Modern]": {
    "jwDiffer.diffAddedBackground": "#c9f0d2",
    "jwDiffer.mergeConflictBackground": "#ffd9d0",
    "jwDiffer.mergeConflictStrongBackground": "#f5a898"
  }
}
```

Typing `jwDiffer.` inside `workbench.colorCustomizations` lists the ids with their descriptions.

A `[<theme>]` key must name the theme as the running VS Code does.
VS Code 1.146 names its built-in themes `Light Modern`, `Dark Modern`, `Light+`, `Dark+`; older releases such as 1.90 name them `Default Light Modern`, `Default Dark Modern`, `Default Light+`, `Default Dark+`.
VS Code 1.146 still accepts the old names in `workbench.colorTheme`, but not in `[<theme>]` keys.

## Install from the Marketplace

Install [jw-differ from the Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=jwilenius.jw-differ), or search for `jw-differ` in VS Code's Extensions view.
You can also run `code --install-extension jwilenius.jw-differ`.

## Install from GitHub Releases

1. Open [Releases](https://github.com/jwilenius/differ/releases/latest).
2. Download the `jw-differ-<version>.vsix` file under **Assets**.
3. In VS Code, run **Extensions: Install from VSIX...** and select that file, or run `code --install-extension jw-differ-<version>.vsix`.

Requires VS Code 1.90 or later; tested with VS Code 1.90 and 1.146.

jw-differ runs the same Git as VS Code's Source Control and honors the `git.path` setting, so Git need not be on `PATH` (for example Git for Windows installed for Git Bash only).

### Upgrading from Differ or `local.jw-differ`

The extension id is now `jwilenius.jw-differ` (publisher `jwilenius`); earlier builds used `local.differ` (Differ) and `local.jw-differ`.
VS Code treats a different id as a different extension: uninstall the old one before installing this one.
The publisher change does not affect command, view, setting or color ids.
From Differ, command, view, context key, setting and color ids moved from `differ.*` to `jwDiffer.*`; update keybindings (including `when` clauses such as `differ.hasConflicts`), `settings.json` entries such as `differ.historyDiffViewer`, and `workbench.colorCustomizations` that use the old ids.
Moved or hidden jw-differ views start in their default places.

## Development

Building, testing, architecture, releases and Marketplace publishing: [DEVELOPMENT.md](DEVELOPMENT.md).

## License

MIT; see [LICENSE](LICENSE).
