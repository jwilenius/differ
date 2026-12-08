import type { ComparisonFile, ResolvedBase } from "./historyTypes";

/** Hex digits shown wherever a commit is abbreviated. */
export const SHORT_HASH_LENGTH = 8;

export function shortHash(oid: string): string {
  return oid.slice(0, SHORT_HASH_LENGTH);
}

/** The path the changed files list shows for `file`: its result path, or the old path of a deleted file. */
export function changedFilePath(file: ComparisonFile): string {
  return file.result?.path ?? file.base?.path ?? "";
}

/** Plain-text name of the tree a comparison starts from: a short hash, `empty tree` or `index`. */
export function describeResolvedBase(base: ResolvedBase): string {
  switch (base.kind) {
    case "commit":
      return shortHash(base.oid);
    case "emptyTree":
      return "empty tree";
    case "index":
      return "index";
  }
}
