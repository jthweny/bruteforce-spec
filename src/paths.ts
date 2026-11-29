import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The package root (where package.json, adapters/, skills/ and src/web-tools.ts live).
 * Found by walking up, because this module runs both as src/paths.ts and bundled into dist/cli.js.
 */
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json")) || !existsSync(join(dir, "skills"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error("Could not find the bruteforce-spec package root.");
    dir = parent;
  }
  return dir;
}

export const PACKAGE_ROOT = packageRoot();
