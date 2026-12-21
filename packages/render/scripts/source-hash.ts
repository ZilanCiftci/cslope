/**
 * The hash of the sources the sheet's bundle is built from (bundle.ts),
 * in Node's modules only, so that the app's test (sheet-library.test.ts)
 * computes it as the build does: each source's repository path and bytes,
 * in order, then jsPDF's version.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function sourceHash(repo: string, sources: string[], jspdf: string): string {
  const h = createHash("sha256");
  for (const s of [...sources].sort()) {
    h.update(`${s}\0`);
    h.update(readFileSync(join(repo, s)));
    h.update("\0");
  }
  h.update(`jspdf ${jspdf}`);
  return h.digest("hex");
}

/** The version of the package of a resolved file (its nearest package.json with a name). */
export function packageVersion(file: string): string {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    const pkg = join(dir, "package.json");
    if (!existsSync(pkg)) continue;
    const json = JSON.parse(readFileSync(pkg, "utf8")) as { name?: string; version?: string };
    if (json.name && json.version) return json.version;
  }
  throw new Error(`No package.json above ${file}`);
}

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
