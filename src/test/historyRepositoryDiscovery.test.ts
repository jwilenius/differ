import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import {
  candidateDirectories,
  configuredRepositoryScan,
  DEFAULT_REPOSITORY_SCAN,
  discoverRepositoryRoots,
  findGitRepositoryRoot,
  findNestedRepositories,
  listRepositoryChoices,
  workspaceScanFolders,
} from "../host/vscode/historyRepositoryDiscovery";
import type { RepositoryScanOptions } from "../host/vscode/historyRepositoryDiscovery";
import { createHistoryRepository, disposeHistoryRepository } from "./gitHistoryFixture";
import { resetVscodeMock, vscodeMock } from "./vscodeMock";

describe("candidateDirectories", () => {
  beforeEach(() => resetVscodeMock());

  it("lists the active editor's directory first, then local workspace folders", () => {
    vscodeMock.activeTextEditor = { document: { uri: vscode.Uri.file("/work/editor/src/a.ts") } } as vscode.TextEditor;
    vscodeMock.workspaceFolders = [
      { uri: vscode.Uri.file("/work/alpha"), name: "alpha", index: 0 },
      { uri: vscode.Uri.parse("vscode-remote://host/work/remote"), name: "remote", index: 1 },
    ];

    expect(candidateDirectories()).toEqual(["/work/editor/src", "/work/alpha"]);
  });
});

describe("workspaceScanFolders", () => {
  beforeEach(() => resetVscodeMock());

  it("lists local workspace folders with their names", () => {
    vscodeMock.workspaceFolders = [
      { uri: vscode.Uri.file("/work/alpha"), name: "Alpha", index: 0 },
      { uri: vscode.Uri.parse("vscode-remote://host/work/remote"), name: "remote", index: 1 },
    ];

    expect(workspaceScanFolders()).toEqual([{ path: "/work/alpha", name: "Alpha" }]);
  });
});

describe("findNestedRepositories", () => {
  let parent: string;

  /** Creates `relative` under the parent folder holding a `.git` directory, or a `.git` file as a worktree has. */
  function makeRepository(relative: string, gitEntry: "directory" | "file" = "directory"): string {
    const directory = path.join(parent, relative);
    fs.mkdirSync(directory, { recursive: true });
    if (gitEntry === "directory") {
      fs.mkdirSync(path.join(directory, ".git"));
    } else {
      fs.writeFileSync(path.join(directory, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    }
    return directory;
  }

  function findInParent(scan: RepositoryScanOptions = DEFAULT_REPOSITORY_SCAN): ReturnType<typeof findNestedRepositories> {
    return findNestedRepositories([{ path: parent, name: "parent" }], scan);
  }

  beforeEach(() => {
    parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jw-differ-scan-")));
  });

  afterEach(() => {
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it("finds repositories one and two levels down, labelled by relative path, but none deeper", async () => {
    const alpha = makeRepository("alpha");
    const beta = makeRepository("group/beta");
    makeRepository("group/sub/too-deep");
    fs.mkdirSync(path.join(parent, "empty", "nested"), { recursive: true });

    const found = await findInParent();

    expect(found).toEqual([{ root: alpha, label: "alpha" }, { root: beta, label: "group/beta" }]);
  });

  it("labels a repository at the folder itself by its name and still scans inside it", async () => {
    fs.mkdirSync(path.join(parent, ".git"));
    const library = makeRepository("vendor/lib");

    const found = await findInParent();

    expect(found).toEqual([{ root: parent, label: path.basename(parent) }, { root: library, label: "vendor/lib" }]);
  });

  it("searches only the folder itself at depth 0", async () => {
    fs.mkdirSync(path.join(parent, ".git"));
    makeRepository("alpha");

    const found = await findInParent({ depth: 0, excludedNames: [] });

    expect(found).toEqual([{ root: parent, label: path.basename(parent) }]);
  });

  it("finds deeper repositories at a greater depth", async () => {
    const deep = makeRepository("group/sub/deep");
    makeRepository("group/sub/deeper/too-deep");

    const found = await findInParent({ depth: 3, excludedNames: [] });

    expect(found).toEqual([{ root: deep, label: "group/sub/deep" }]);
  });

  it("skips folders whose name is excluded at any depth, and only those", async () => {
    makeRepository("build");
    makeRepository("group/build");
    makeRepository("vendor/lib");
    const modules = makeRepository("node_modules/package");
    const buildTools = makeRepository("build-tools");

    const found = await findInParent({ depth: 2, excludedNames: ["build", "vendor"] });

    expect(found).toEqual([{ root: buildTools, label: "build-tools" }, { root: modules, label: "node_modules/package" }]);
  });

  it("counts a .git file, as worktrees and submodules have", async () => {
    const worktree = makeRepository("worktree", "file");

    expect(await findInParent()).toEqual([{ root: worktree, label: "worktree" }]);
  });

  it("counts a .git that is a symbolic link to a Git directory", async () => {
    const gitDirectory = path.join(parent, "store", "linked.git");
    fs.mkdirSync(gitDirectory, { recursive: true });
    const linked = path.join(parent, "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(gitDirectory, path.join(linked, ".git"), "dir");

    expect(await findInParent()).toEqual([{ root: linked, label: "linked" }]);
  });

  it("skips node_modules, dot directories and symbolic links to directories", async () => {
    makeRepository("node_modules");
    makeRepository("node_modules/package");
    makeRepository(".hidden/repository");
    const kept = makeRepository("kept");
    fs.symlinkSync(kept, path.join(parent, "link"), "dir");
    fs.mkdirSync(path.join(parent, "outer"));
    fs.symlinkSync(kept, path.join(parent, "outer", "link"), "dir");

    expect(await findInParent()).toEqual([{ root: kept, label: "kept" }]);
  });

  it("prefixes labels with the folder name in a multi-root workspace and lists each root once", async () => {
    const alpha = makeRepository("one/alpha");
    const beta = makeRepository("two/beta");
    const folders = [
      { path: path.join(parent, "one"), name: "First" },
      { path: path.join(parent, "two"), name: "Second" },
      { path: parent, name: "parent" },
    ];

    const found = await findNestedRepositories(folders, DEFAULT_REPOSITORY_SCAN);

    expect(found).toEqual([{ root: alpha, label: "First/alpha" }, { root: beta, label: "Second/beta" }]);
  });

  it("adds the parent folder's name to labels that two workspace folders of the same name share", async () => {
    const workApp = makeRepository("work/app/api");
    const homeApp = makeRepository("home/app/api");
    const workWeb = makeRepository("work/app/web");
    const folders = [
      { path: path.join(parent, "work", "app"), name: "app" },
      { path: path.join(parent, "home", "app"), name: "app" },
    ];

    const found = await findNestedRepositories(folders, DEFAULT_REPOSITORY_SCAN);

    expect(found).toEqual([
      { root: workWeb, label: "app/web" },
      { root: homeApp, label: "home/app/api" },
      { root: workApp, label: "work/app/api" },
    ]);
  });

  it("adds parent folder names until shared labels differ", async () => {
    const first = makeRepository("a/work/app/api");
    const second = makeRepository("b/work/app/api");
    const folders = [
      { path: path.join(parent, "a", "work", "app"), name: "app" },
      { path: path.join(parent, "b", "work", "app"), name: "app" },
    ];

    const found = await findNestedRepositories(folders, DEFAULT_REPOSITORY_SCAN);

    expect(found).toEqual([{ root: first, label: "a/work/app/api" }, { root: second, label: "b/work/app/api" }]);
  });

  it("labels a repository at a renamed workspace folder by the folder's name, as the repositories below it", async () => {
    const web = makeRepository("web");
    const library = makeRepository("web/packages/ui");
    const folders = [
      { path: web, name: "Frontend" },
      { path: path.join(parent, "other"), name: "other" },
    ];

    const found = await findNestedRepositories(folders, DEFAULT_REPOSITORY_SCAN);

    expect(found).toEqual([{ root: web, label: "Frontend" }, { root: library, label: "Frontend/packages/ui" }]);
  });

  it("finds nothing in a folder that cannot be read", async () => {
    expect(await findNestedRepositories([{ path: path.join(parent, "missing"), name: "missing" }], DEFAULT_REPOSITORY_SCAN)).toEqual([]);
  });
});

describe("configuredRepositoryScan", () => {
  beforeEach(() => resetVscodeMock());

  it("scans two levels below each folder, skipping node_modules, by default", () => {
    expect(configuredRepositoryScan()).toEqual({ depth: 2, excludedNames: ["node_modules"] });
  });

  it("reads the configured depth and excluded folder names", () => {
    vscodeMock.configuration.set("jwDiffer.repositoryScanDepth", 4);
    vscodeMock.configuration.set("jwDiffer.repositoryScanExclude", ["build", "vendor"]);

    expect(configuredRepositoryScan()).toEqual({ depth: 4, excludedNames: ["build", "vendor"] });
  });

  it("keeps a hand-edited depth within 0 to 5 and whole", () => {
    vscodeMock.configuration.set("jwDiffer.repositoryScanDepth", 9);
    expect(configuredRepositoryScan().depth).toBe(5);

    vscodeMock.configuration.set("jwDiffer.repositoryScanDepth", -1);
    expect(configuredRepositoryScan().depth).toBe(0);

    vscodeMock.configuration.set("jwDiffer.repositoryScanDepth", 2.7);
    expect(configuredRepositoryScan().depth).toBe(2);
  });

  it("falls back to the defaults for values of the wrong type and ignores entries that are not names", () => {
    vscodeMock.configuration.set("jwDiffer.repositoryScanDepth", "deep");
    vscodeMock.configuration.set("jwDiffer.repositoryScanExclude", "build");
    expect(configuredRepositoryScan()).toEqual({ depth: 2, excludedNames: ["node_modules"] });

    vscodeMock.configuration.set("jwDiffer.repositoryScanExclude", ["build", 3, ""]);
    expect(configuredRepositoryScan().excludedNames).toEqual(["build"]);
  });
});

describe("listRepositoryChoices", () => {
  it("merges choices by root, keeping the first label, and sorts them by label ignoring case", () => {
    const nested = [
      { root: "/p/zeta", label: "zeta" },
      { root: "/p/group/Beta", label: "group/Beta" },
      { root: "/p/alpha", label: "alpha" },
    ];
    const opened = [
      { root: "/p/group/Beta", label: "Beta" },
      { root: "/elsewhere/Gamma", label: "Gamma" },
    ];

    expect(listRepositoryChoices(nested, opened).map((choice) => choice.label)).toEqual(["alpha", "Gamma", "group/Beta", "zeta"]);
  });
});

describe("discoverRepositoryRoots", () => {
  it("returns distinct roots in order and reports failed lookups", async () => {
    const roots: Readonly<Record<string, string | null>> = { "/a/x": "/a", "/a/y": "/a", "/b": "/b", "/none": null };
    const failures: string[] = [];
    const findRoot = (directory: string): Promise<string | null> => directory === "/broken"
      ? Promise.reject(new Error("Git executable was not found."))
      : Promise.resolve(roots[directory] ?? null);

    const result = await discoverRepositoryRoots(["/a/x", "/broken", "/none", "/b", "/a/y"], findRoot, (directory) => failures.push(directory));

    expect(result).toEqual({ roots: ["/a", "/b"], problem: "Git executable was not found." });
    expect(failures).toEqual(["/broken"]);
  });
});

describe("findGitRepositoryRoot", () => {
  it("returns the canonical work-tree root for a nested directory and null outside a repository", async () => {
    const fixture = createHistoryRepository();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "jw-differ-outside-"));
    try {
      const nested = path.join(fixture.root, "src", "deep");
      fs.mkdirSync(nested, { recursive: true });

      expect(await findGitRepositoryRoot(nested)).toBe(fixture.root);
      expect(await findGitRepositoryRoot(outside)).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      disposeHistoryRepository(fixture);
    }
  });

  it("returns null in the git directory, which has no work tree", async () => {
    const fixture = createHistoryRepository();
    try {
      expect(await findGitRepositoryRoot(path.join(fixture.root, ".git"))).toBeNull();
    } finally {
      disposeHistoryRepository(fixture);
    }
  });

  it("reports a repository Git refuses as unsafe as an error instead of no repository", async () => {
    const fixture = createHistoryRepository();
    vi.stubEnv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1");
    try {
      const finding = findGitRepositoryRoot(fixture.root);

      await expect(finding).rejects.toMatchObject({ name: "HistoryGitError", exitCode: 128, message: /dubious ownership/ });
    } finally {
      vi.unstubAllEnvs();
      disposeHistoryRepository(fixture);
    }
  });
});
