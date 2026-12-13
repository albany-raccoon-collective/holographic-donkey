import { expect, test } from "bun:test";
import { dirname, relative, resolve, sep } from "node:path";

const SRC = import.meta.dir;
const TEST_DIR = resolve(SRC, "test");

// `from "x"`, `import "x"`, `import("x")`, and `require("x")`.
const SPECIFIER = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g;

test("no file outside src/test and the *.test.ts files imports from src/test", async () => {
  const offenders: string[] = [];
  for await (const path of new Bun.Glob("**/*.ts").scan({
    cwd: SRC,
    absolute: true,
  })) {
    const name = relative(SRC, path);
    if (name.startsWith(`test${sep}`) || name.endsWith(".test.ts")) continue;
    const source = await Bun.file(path).text();
    for (const [, specifier] of source.matchAll(SPECIFIER)) {
      if (!specifier?.startsWith(".")) continue;
      const target = resolve(dirname(path), specifier);
      if (target === TEST_DIR || target.startsWith(TEST_DIR + sep)) {
        offenders.push(`${name} imports ${specifier}`);
      }
    }
  }
  expect(offenders).toEqual([]);
});
