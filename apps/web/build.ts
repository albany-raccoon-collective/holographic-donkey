import { rm } from "node:fs/promises";
import { join } from "node:path";

// Builds the web UI into `outdir` (default `dist/`): HTML, hashed JS and CSS
// files, and no inline scripts, so the pages run under a strict
// Content-Security-Policy. The build deletes `outdir` first, so give each
// build that can run beside another build its own folder.

export const distDir = join(import.meta.dir, "dist");

export async function build(
  entrypoints: string[] = ["index.html"],
  outdir = distDir,
) {
  await rm(outdir, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: entrypoints.map((entry) => join(import.meta.dir, entry)),
    outdir,
    root: import.meta.dir,
    publicPath: "/",
    minify: true,
    sourcemap: "linked",
    // React's production build: smaller, and no development warnings.
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    naming: { asset: "[dir]/[name]-[hash].[ext]" },
  });
  if (!result.success) {
    throw new AggregateError(result.logs, "web UI build failed");
  }
  return result;
}

if (import.meta.main) {
  const result = await build();
  for (const output of result.outputs) console.log(output.path);
}
