import { existsSync, watch } from "node:fs";
import { dirname, basename } from "node:path";

export async function waitForFile(path: string): Promise<void> {
  if (existsSync(path)) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = watch(dirname(path), (_event, name) => {
    if (name === basename(path)) { watcher.close(); resolve(); }
  });
  if (existsSync(path)) { watcher.close(); resolve(); }
  await promise;
}
export {};
