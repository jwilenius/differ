import { describe, expect, it } from "vitest";
import { changedFilePath } from "../model/historyLabels";
import type { ComparisonFile, ComparisonFileSide } from "../model/historyTypes";

function side(path: string): ComparisonFileSide {
  return { path, blob: "a".repeat(40), mode: "100644" };
}

function file(status: ComparisonFile["status"], base: ComparisonFileSide | null, result: ComparisonFileSide | null): ComparisonFile {
  return { id: "f", status, base, result, contentKind: "text" };
}

describe("changedFilePath", () => {
  it.each([
    ["an added file's new path", file("added", null, side("src/new.ts")), "src/new.ts"],
    ["a modified file's path", file("modified", side("src/a.ts"), side("src/a.ts")), "src/a.ts"],
    ["a renamed file's new path", file("renamed", side("src/old.ts"), side("src/renamed.ts")), "src/renamed.ts"],
    ["a deleted file's old path", file("deleted", side("src/gone.ts"), null), "src/gone.ts"],
  ])("is %s", (_name, changedFile, expected) => {
    expect(changedFilePath(changedFile)).toBe(expected);
  });
});
