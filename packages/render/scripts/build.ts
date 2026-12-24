/**
 * Build the sheet's bundle for the Python library and commit it:
 *
 *   bun packages/render/scripts/build.ts
 *
 * writes packages/engine-rs/crates/cslope-py/sheet/sheet.js and its
 * BUILD-INFO.json. Run it after a change to the PDF drawing (the files
 * BUILD-INFO.json lists); the app's test sheet-library.test.ts and
 * check-fresh.ts fail until it is run.
 *
 * The bundle's bytes depend on the version of Bun that builds it, and CI
 * builds it again and compares: build with the version package.json pins
 * (packageManager), for example `bunx bun@1.4.2 packages/render/scripts/build.ts`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { bundle, OUT_DIR, OUT_INFO, OUT_JS, REPO } from "./bundle";

const pinned = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { packageManager: string }).packageManager.replace(/^bun@/, "");
if (Bun.version !== pinned) {
  console.error(`The sheet bundle is built with Bun ${pinned} (package.json), not ${Bun.version}: run bunx bun@${pinned} packages/render/scripts/build.ts`);
  process.exit(1);
}

const { js, info } = await bundle();
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_JS, js);
writeFileSync(OUT_INFO, `${JSON.stringify(info, null, 2)}\n`);
console.log(`${relative(REPO, OUT_JS)}: ${info.bytes} bytes from ${info.sources.length} sources (source hash ${info.sourceHash.slice(0, 12)}).`);
