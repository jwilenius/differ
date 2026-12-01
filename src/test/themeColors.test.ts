import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

interface ColorContribution {
  readonly id: string;
  readonly description: string;
  readonly defaults: { readonly dark: string; readonly light: string; readonly highContrast: string };
}

interface Manifest {
  readonly contributes: { readonly colors: readonly ColorContribution[] };
}

const root = path.join(__dirname, "..", "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as Manifest;
const stylesheets = ["diff.css", "merge.css"].map((name) => fs.readFileSync(path.join(root, "media", name), "utf8"));
const highlighterSource = fs.readFileSync(path.join(root, "src", "host", "vscode", "selectedChangeHighlighter.ts"), "utf8");
/** Colours of editor decorations, which the highlighter of selected changes names as theme colours. */
const editorColors = manifest.contributes.colors.filter((color) => highlighterSource.includes(`"${color.id}"`));
/** Colours of the webviews; every other contributed colour. */
const colors = manifest.contributes.colors.filter((color) => !editorColors.includes(color));

/** A webview sees colour `a.b` as `--vscode-a-b`; VS Code replaces only the first dot. */
function cssVariable(colorId: string): string {
  return `--vscode-${colorId.replace(".", "-")}`;
}

function declarations(css: string, pattern: RegExp): string[] {
  return [...css.matchAll(pattern)].map((match) => match[1]);
}

describe("themable change colours", () => {
  it("contributes ids the webview can expose as CSS variables", () => {
    for (const color of manifest.contributes.colors) {
      expect(color.id).toMatch(/^jwDiffer\.[A-Za-z]+$/);
      expect(color.description).not.toBe("");
    }
  });

  it("feeds each contributed colour into the stylesheets with its dark default as the fallback", () => {
    const css = stylesheets.join("\n");

    for (const color of colors) {
      expect(css).toContain(`var(${cssVariable(color.id)}, ${color.defaults.dark})`);
    }
  });

  it("references only contributed colours from the extension's namespace", () => {
    const contributed = colors.map((color) => cssVariable(color.id));
    const referenced = stylesheets.flatMap((css) => declarations(css, /var\((--vscode-jwDiffer-[\w-]+)/g));

    expect(referenced.length).toBeGreaterThan(0);
    expect(contributed).toEqual(expect.arrayContaining(referenced));
  });

  it("hard-codes no change colour, so no theme block overrides the user's", () => {
    const values = stylesheets.flatMap((css) => declarations(css, /--chg-[\w-]+:\s*([^;]+);/g));

    expect(values.length).toBeGreaterThan(0);
    for (const value of values) {
      expect(value).toMatch(/^var\(--(vscode-jwDiffer|chg)-/);
    }
  });
});

describe("selected change colours", () => {
  it("gives the editor highlights of selected changes a background, a bar and an overview ruler colour per kind", () => {
    expect(editorColors.map((color) => color.id).sort()).toEqual([
      "jwDiffer.selectedChangeBackground",
      "jwDiffer.selectedChangeBar",
      "jwDiffer.selectedChangeEditedBackground",
      "jwDiffer.selectedChangeEditedBar",
      "jwDiffer.selectedChangeEditedOverviewRuler",
      "jwDiffer.selectedChangeOverviewRuler",
    ]);
  });

  it("keeps each background faint, with a translucent alpha channel in every theme", () => {
    const backgrounds = editorColors.filter((color) => color.id.endsWith("Background"));

    for (const color of backgrounds) {
      for (const value of Object.values(color.defaults)) {
        expect(value).toMatch(/^#[\da-f]{6}[0-3][\da-f]$/);
      }
    }
  });

  it("keeps each bar opaque in every theme, so that it stands out beside the text", () => {
    const bars = editorColors.filter((color) => color.id.endsWith("Bar"));

    for (const color of bars) {
      for (const value of Object.values(color.defaults)) {
        expect(value).toMatch(/^#[\da-f]{6}$/);
      }
    }
  });
});

describe("overview ruler mark colours", () => {
  /** The background of the rule for marks of `kind`, from whichever stylesheet sets it last. */
  function markBackground(kind: string): string | undefined {
    const pattern = new RegExp(`\\.overview-mark\\.overview-${kind}\\s*\\{\\s*background:\\s*([^;]+);`, "g");
    return stylesheets.flatMap((css) => declarations(css, pattern)).at(-1);
  }

  it.each([
    ["modified", "modifiedForeground"],
    ["added", "addedForeground"],
    ["deleted", "deletedForeground"],
    ["conflict", "errorForeground"],
  ])("draws %s marks in the editor's overview ruler colour %s, not the pane tints", (kind, rulerColor) => {
    expect(markBackground(kind)).toMatch(new RegExp(`^var\\(--vscode-editorOverviewRuler-${rulerColor}, rgba\\([\\d., ]+\\)\\)$`));
  });
});
