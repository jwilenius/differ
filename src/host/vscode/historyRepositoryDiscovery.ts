import type { Dirent } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { readInWorkTree } from "../../git/gitWorkTree";
import { runHistoryGit } from "../../git/historyGitCommand";

/** Canonical repository root containing a directory, or null when it is not in a repository. */
export type RepositoryRootFinder = (directory: string) => Promise<string | null>;

/** Lists the repositories found below workspace folders; never throws. */
export type NestedRepositoryFinder = (folders: readonly RepositoryScanFolder[]) => Promise<readonly RepositoryChoice[]>;

/** A local workspace folder, named as VS Code shows it. */
export interface RepositoryScanFolder {
  readonly path: string;
  readonly name: string;
}

/** A repository the picker offers. */
export interface RepositoryChoice {
  /** Canonical work-tree root. */
  readonly root: string;
  readonly label: string;
}

/** A found repository whose label starts with the name of `labelStart`, the directory a duplicate label grows from. */
interface LabelledRepository extends RepositoryChoice {
  readonly labelStart: string;
}

/** Levels below a workspace folder searched for repositories: its children and grandchildren. */
const NESTED_REPOSITORY_DEPTH = 2;
const GIT_ENTRY = ".git";
const SKIPPED_DIRECTORY = "node_modules";
const labelCollator = new Intl.Collator(undefined, { sensitivity: "base" });

export interface RepositoryDiscoveryResult {
  /** Distinct roots in the order their directories were given. */
  readonly roots: readonly string[];
  /** Why a directory could not be inspected, such as Git missing; null when every lookup ran. */
  readonly problem: string | null;
}

/** Local folders of the workspace and the active editor, active editor first. */
export function candidateDirectories(): readonly string[] {
  const editorUri = vscode.window.activeTextEditor?.document.uri;
  const editorDirectories = editorUri?.scheme === "file" ? [path.dirname(editorUri.fsPath)] : [];
  const folderDirectories = (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
  return [...editorDirectories, ...folderDirectories];
}

/** Local workspace folders, in workspace order. */
export function workspaceScanFolders(): readonly RepositoryScanFolder[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => ({ path: folder.uri.fsPath, name: folder.name }));
}

/**
 * Repositories at each folder and up to two levels below it, sorted by label: directories holding a `.git` directory,
 * a `.git` file as linked worktrees and submodules have, or a link named `.git`. Only directory entries are read; dot directories,
 * `node_modules` and symbolic links are not descended into. A root found through several folders is listed once, for
 * the first. A repository below a folder is labelled by its relative path, prefixed with the folder's name when there
 * are several folders; one at a folder itself by the folder's name when there are several folders and by its directory
 * name otherwise. Labels that several repositories share, as when two folders have the same name, start with as many
 * parent directory names as needed to tell them apart.
 */
export async function findNestedRepositories(folders: readonly RepositoryScanFolder[]): Promise<readonly RepositoryChoice[]> {
  const isMultiRoot = folders.length > 1;
  const repositoriesByFolder = await Promise.all(folders.map(async (folder) => {
    const directories = await findRepositoryDirectories(folder.path, 0);
    const repositories = await Promise.all(directories.map((directory) => labelRepository(folder, directory, isMultiRoot)));
    return repositories.filter((repository): repository is LabelledRepository => repository !== null);
  }));
  const choices = distinguishLabels(distinctByRoot(repositoriesByFolder.flat()));
  return sortByLabel(choices);
}

/** `preferred` and `others` merged by root, a root keeping its first label, sorted by label ignoring case. */
export function listRepositoryChoices(preferred: readonly RepositoryChoice[], others: readonly RepositoryChoice[]): readonly RepositoryChoice[] {
  return sortByLabel(distinctByRoot([...preferred, ...others]));
}

/** The first of `choices` for each root, in their order. */
function distinctByRoot<T extends RepositoryChoice>(choices: readonly T[]): readonly T[] {
  const choicesByRoot = new Map<string, T>();
  for (const choice of choices) {
    if (!choicesByRoot.has(choice.root)) {
      choicesByRoot.set(choice.root, choice);
    }
  }
  return [...choicesByRoot.values()];
}

function sortByLabel(choices: readonly RepositoryChoice[]): readonly RepositoryChoice[] {
  return [...choices].sort((left, right) => labelCollator.compare(left.label, right.label) || (left.root < right.root ? -1 : 1));
}

/**
 * Prefixes each shared label with the name of the directory above where it starts, repeating until the labels differ
 * or reach the file-system root; a label no other repository shares stays as it is.
 */
function distinguishLabels(repositories: readonly LabelledRepository[]): readonly RepositoryChoice[] {
  const labelCounts = new Map<string, number>();
  repositories.forEach((repository) => labelCounts.set(repository.label, (labelCounts.get(repository.label) ?? 0) + 1));
  const needsParent = (repository: LabelledRepository): boolean => {
    const isShared = (labelCounts.get(repository.label) ?? 0) > 1;
    return isShared && path.dirname(repository.labelStart) !== repository.labelStart;
  };
  if (!repositories.some(needsParent)) {
    return repositories.map(({ root, label }) => ({ root, label }));
  }
  return distinguishLabels(repositories.map((repository) => needsParent(repository) ? withParentInLabel(repository) : repository));
}

function withParentInLabel(repository: LabelledRepository): LabelledRepository {
  const parent = path.dirname(repository.labelStart);
  return { root: repository.root, label: `${path.basename(parent)}/${repository.label}`, labelStart: parent };
}

/** `directory` when it holds a `.git` entry, then repository directories below it down to the scan depth. */
async function findRepositoryDirectories(directory: string, depth: number): Promise<readonly string[]> {
  const entries = await readDirectoryEntries(directory);
  const isRepository = entries.some((entry) => entry.name === GIT_ENTRY && (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink()));
  const own = isRepository ? [directory] : [];
  if (depth === NESTED_REPOSITORY_DEPTH) {
    return own;
  }
  const subdirectories = entries.filter(isScannedSubdirectory);
  const nested = await Promise.all(subdirectories.map((entry) => findRepositoryDirectories(path.join(directory, entry.name), depth + 1)));
  return [...own, ...nested.flat()];
}

/** A plain directory worth searching; a symbolic link reports neither as a directory nor here. */
function isScannedSubdirectory(entry: Dirent): boolean {
  return entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== SKIPPED_DIRECTORY;
}

/** Entries of `directory`; none when it cannot be read, as a scan only skips what it cannot see. */
async function readDirectoryEntries(directory: string): Promise<readonly Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function labelRepository(folder: RepositoryScanFolder, directory: string, isMultiRoot: boolean): Promise<LabelledRepository | null> {
  let root: string;
  try {
    root = await realpath(directory);
  } catch {
    return null;
  }
  const relativePath = path.relative(folder.path, directory).split(path.sep).join("/");
  if (relativePath === "" && isMultiRoot) {
    return { root, label: folder.name, labelStart: folder.path };
  }
  if (relativePath === "") {
    return { root, label: path.basename(root) || root, labelStart: root };
  }
  if (isMultiRoot) {
    return { root, label: `${folder.name}/${relativePath}`, labelStart: folder.path };
  }
  const firstSegment = relativePath.split("/")[0]!;
  return { root, label: relativePath, labelStart: path.join(folder.path, firstSegment) };
}

/** Looks up each directory's root in turn; a failing lookup is reported through `onError` and skipped. */
export async function discoverRepositoryRoots(
  directories: readonly string[],
  findRoot: RepositoryRootFinder,
  onError: (directory: string, error: unknown) => void,
): Promise<RepositoryDiscoveryResult> {
  const roots: string[] = [];
  let problem: string | null = null;
  for (const directory of directories) {
    try {
      const root = await findRoot(directory);
      if (root !== null && !roots.includes(root)) {
        roots.push(root);
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
      onError(directory, error);
    }
  }
  return { roots, problem };
}

/**
 * `rev-parse --show-toplevel`, canonicalised; null when `directory` is not in a work tree. Missing Git and other Git
 * failures, such as a repository Git refuses as unsafe, throw.
 */
export async function findGitRepositoryRoot(directory: string): Promise<string | null> {
  const showTopLevel = async (): Promise<Buffer | null> => {
    const { stdout } = await runHistoryGit({ cwd: directory, args: ["rev-parse", "--show-toplevel"] });
    return stdout;
  };
  const output = await readInWorkTree(directory, showTopLevel, null);
  if (output === null) {
    return null;
  }
  const topLevel = output.toString("utf8").replace(/\n$/, "");
  return topLevel === "" ? null : realpath(topLevel);
}
