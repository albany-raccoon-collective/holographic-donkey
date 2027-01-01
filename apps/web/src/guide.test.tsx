import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  GUIDE_BASE_URL,
  GuideLink,
  type GuidePage,
  guideUrl,
} from "./guide.tsx";

const GUIDE_DIR = join(import.meta.dir, "../../../docs/guide");
const pages = readdirSync(GUIDE_DIR);
// Every page that a component names, and the source file that names it.
const LINKED: GuidePage[] = [
  "README.md",
  "integrations.md",
  "peers.md",
  "store.md",
];

describe("guide links (#1037)", () => {
  test("the base URL is the guide folder on GitHub main", () => {
    expect(GUIDE_BASE_URL).toBe(
      "https://github.com/albany-raccoon-collective/holographic-donkey/blob/main/docs/guide/",
    );
  });

  test.each(LINKED)("%s exists in docs/guide", (page) => {
    expect(pages).toContain(page);
    expect(guideUrl(page)).toBe(`${GUIDE_BASE_URL}${page}`);
  });

  test("a link opens in a new tab with noopener", () => {
    const html = renderToStaticMarkup(
      <GuideLink page="store.md">Guide</GuideLink>,
    );
    expect(html).toContain(`href="${GUIDE_BASE_URL}store.md"`);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener"');
  });

  test("each page in the source is a page of docs/guide", () => {
    const src = join(import.meta.dir);
    const files = [
      "Shell.tsx",
      "pages/store.tsx",
      "pages/peers.tsx",
      "pages/integrations.tsx",
    ];
    const used: string[] = [];
    for (const f of files) {
      const text = require("node:fs").readFileSync(join(src, f), "utf8");
      for (const m of text.matchAll(/<GuideLink page="([^"]+)"/g))
        used.push(m[1]);
    }
    // Two in pages/integrations.tsx: Integrations and the Discord link (#1048).
    expect(used.length).toBe(5);
    for (const page of used) expect(pages).toContain(page);
  });
});
