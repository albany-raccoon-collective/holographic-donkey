import { join } from "node:path";

/**
 * Bundles husk/services/hd-services.ts and its YAML parser into one Node
 * script, and returns its text. husk-files.ts imports it as a Bun macro, so
 * it runs when the host agent is built (and when a test loads the file), and
 * the binary carries the text. Bun cannot call Bun.build in a macro, so this
 * runs the `bun build` command.
 */
export function bundleHdServices(): string {
  const entry = join(import.meta.dir, "../../../husk/services/hd-services.ts");
  const result = Bun.spawnSync(
    [process.execPath, "build", entry, "--target=node", "--minify"],
    { stderr: "pipe", env: { ...process.env, BUN_BE_BUN: "1" } },
  );
  if (result.exitCode !== 0) {
    throw new Error(`bundling hd-services failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}
