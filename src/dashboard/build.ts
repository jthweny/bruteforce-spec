/**
 * Builds the dashboard app (src/dashboard/app) for the browser. Bun only: the server imports this
 * from source under Bun to serve the app from memory, and `bun src/dashboard/build.ts [outdir]`
 * writes the same files for the Node bundle to serve (default dist/dashboard).
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";

export type DashboardAsset = { path: string; contentType: string; body: Uint8Array };

const ENTRY = join(import.meta.dir, "app", "index.html");

/** Every built file, with paths starting at "/" ("/index.html", "/chunk-<hash>.js", ...). */
export async function buildDashboardAssets(): Promise<DashboardAsset[]> {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: "browser",
    minify: true,
    plugins: [tailwind],
    naming: { entry: "[name].[ext]", chunk: "[name]-[hash].[ext]", asset: "[name]-[hash].[ext]" },
    // Fonts stay separate hashed files: the browser fetches only the subsets a page uses, and caches them for good.
    loader: { ".woff2": "file" },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!result.success) throw new AggregateError(result.logs, "The dashboard app did not build.");
  return Promise.all(result.outputs.map(async output => ({
    path: `/${output.path.replace(/^\.?\//, "")}`,
    contentType: output.type,
    body: new Uint8Array(await output.arrayBuffer()),
  })));
}

async function writeAssets(outdir: string): Promise<void> {
  const assets = await buildDashboardAssets();
  await rm(outdir, { recursive: true, force: true });
  for (const asset of assets) {
    const target = join(outdir, asset.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, asset.body);
  }
  process.stdout.write(`Built the dashboard into ${outdir}: ${assets.map(asset => asset.path).join(", ")}\n`);
}

if (import.meta.main) await writeAssets(resolve(process.argv[2] ?? join(import.meta.dir, "..", "..", "dist", "dashboard")));
