// Checks the user guide (#1037): each page ends with a "Source files" list,
// each listed path exists in the repo, and the index links each page.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const guideDir = import.meta.dir;
const repoRoot = resolve(guideDir, "../..");

const pages = readdirSync(guideDir)
  .filter((name) => name.endsWith(".md") && name !== "README.md")
  .sort();

/** The paths in the "## Source files" section of a page, in order. */
function sourceFiles(markdown: string): string[] {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === "## Source files");
  if (start === -1) return [];
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("#")) break;
    const match = /^- `([^`]+)`/.exec(line.trim());
    if (match?.[1]) paths.push(match[1]);
  }
  return paths;
}

/** The listed paths that do not exist under `root`, or that leave it. */
function missingPaths(paths: string[], root: string): string[] {
  return paths.filter(
    (path) =>
      path.startsWith("/") ||
      path.split("/").includes("..") ||
      !existsSync(join(root, path)),
  );
}

describe("sourceFiles", () => {
  test("reads the list up to the next heading", () => {
    const page = [
      "# Page",
      "## Source files",
      "- `a/b.ts`",
      "- `c/` (the folder)",
      "## Later",
      "- `not/this.ts`",
    ].join("\n");
    expect(sourceFiles(page)).toEqual(["a/b.ts", "c/"]);
  });

  test("gives no paths when the section is missing", () => {
    expect(sourceFiles("# Page\n- `a/b.ts`\n")).toEqual([]);
  });

  test("finds a path that does not exist", () => {
    expect(
      missingPaths(
        ["PLAN.md", "docs/guide/no-such-file.ts", "../repo/PLAN.md"],
        repoRoot,
      ),
    ).toEqual(["docs/guide/no-such-file.ts", "../repo/PLAN.md"]);
  });
});

describe("user guide pages", () => {
  test("the guide has pages", () => {
    expect(pages.length).toBeGreaterThan(0);
  });

  const index = readFileSync(join(guideDir, "README.md"), "utf8");

  for (const page of pages) {
    describe(page, () => {
      const text = readFileSync(join(guideDir, page), "utf8");
      const paths = sourceFiles(text);

      test("has a Source files list", () => {
        expect(paths.length).toBeGreaterThan(0);
      });

      test("lists only paths that exist", () => {
        expect(missingPaths(paths, repoRoot)).toEqual([]);
      });

      test("is linked from the index", () => {
        expect(index).toContain(`](${page})`);
      });
    });
  }

  test("each link to a guide page in the index goes to a page", () => {
    // Links with a "/" go out of docs/guide, such as ../../PLAN.md.
    const links = [...index.matchAll(/\]\(([^)#/]+\.md)\)/g)].map((m) => m[1]);
    for (const link of links) {
      expect(pages).toContain(link as string);
    }
  });
});
