/**
 * Check that the committed bundle of the sheet was built from the sources
 * as they are, and that it is the file BUILD-INFO.json records:
 *
 *   bun packages/render/scripts/check-fresh.ts
 *
 * The app's test sheet-library.test.ts checks the same in CI.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { jspdfVersion, OUT_INFO, OUT_JS, REPO, type BuildInfo } from "./bundle";
import { sha256, sourceHash } from "./source-hash";

const rebuild = "run `bun packages/render/scripts/build.ts` and commit packages/engine-rs/crates/cslope-py/sheet";
function fail(message: string): never {
  console.error(`${message}: ${rebuild}.`);
  process.exit(1);
}

if (!existsSync(OUT_JS) || !existsSync(OUT_INFO)) fail("No sheet bundle");
const info = JSON.parse(readFileSync(OUT_INFO, "utf8")) as BuildInfo;
if (sha256(readFileSync(OUT_JS)) !== info.bundleSha256) fail("sheet.js is not the file BUILD-INFO.json records");
const missing = info.sources.filter((s) => !existsSync(join(REPO, s)));
if (missing.length > 0) fail(`Sources of the bundle are gone (${missing.join(", ")})`);
const now = sourceHash(REPO, info.sources, jspdfVersion());
if (now !== info.sourceHash) fail(`The sheet's sources changed since its build (source hash ${now.slice(0, 12)}, built from ${info.sourceHash.slice(0, 12)})`);
console.log(`The sheet bundle is fresh (source hash ${now.slice(0, 12)}, ${info.bytes} bytes).`);
