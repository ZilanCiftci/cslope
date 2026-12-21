/**
 * The bundle of the sheet's drawing (src/sheet.ts and the app's PDF export
 * it imports), as one script for the Python library's embedded JavaScript
 * engine, and the hash of the sources it was built from. Used by build.ts
 * (writes it) and check-fresh.ts (compares with the committed one).
 */
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { packageVersion, sha256, sourceHash } from "./source-hash";

export const RENDER = resolve(import.meta.dirname, "..");
export const REPO = resolve(RENDER, "../..");
/** Where the bundle is committed: inside the Python crate, so that its sdist has it. */
export const OUT_DIR = join(REPO, "packages/engine-rs/crates/cslope-py/sheet");
export const OUT_JS = join(OUT_DIR, "sheet.js");
export const OUT_INFO = join(OUT_DIR, "BUILD-INFO.json");

const ENGINE_MODULE = join(REPO, "packages/engine/src/engine.ts");
const UNDERLAY_MODULE = join(REPO, "packages/desktop/src/features/drawings/pdf-underlay.ts");
const DESKTOP_SRC = join(REPO, "packages/desktop/src");

export interface BuildInfo {
  /** sha256 of the sources (their paths and bytes) and of jsPDF's version. */
  sourceHash: string;
  /** sha256 of sheet.js. */
  bundleSha256: string;
  bytes: number;
  jspdf: string;
  /** The sources, relative to the repository. */
  sources: string[];
}

/** The repository path of a file, with forward slashes. */
const repoPath = (file: string) => relative(REPO, file).split("\\").join("/");

/** jsPDF's version as the app resolves it. */
export function jspdfVersion(): string {
  return packageVersion(Bun.resolveSync("jspdf", DESKTOP_SRC));
}

/** Build the bundle in memory. */
export async function bundle(): Promise<{ js: string; info: BuildInfo }> {
  const inlined: string[] = [];
  const result = await Bun.build({
    entrypoints: [join(RENDER, "src/sheet.ts")],
    target: "browser",
    format: "iife",
    minify: true,
    metafile: true,
    // (the app's build-time constants; the drawing does not print them)
    define: { __APP_VERSION__: '""', __APP_RELEASE_DATE__: '""', __ENGINE_BUILD__: '{"version":"","sourceHash":""}' },
    plugins: [
      {
        name: "cslope-sheet",
        setup(b) {
          // The engine package of this checkout (a linked node_modules may point to another).
          b.onResolve({ filter: /^@cslope\/engine$/ }, () => ({ path: join(REPO, "packages/engine/src/index.ts") }));
          // The engine: the host's geometry functions (src/geometry.ts), not WebAssembly.
          b.onResolve({ filter: /(^|\/)engine(\.ts)?$/ }, (a) => {
            const target = resolve(dirname(a.importer), a.path);
            return target === ENGINE_MODULE || `${target}.ts` === ENGINE_MODULE ? { path: join(RENDER, "src/geometry.ts") } : undefined;
          });
          // The placed drawings stay in the app (a PDF reader and a canvas): never called without them.
          b.onResolve({ filter: /pdf-underlay$/ }, (a) => {
            const target = `${resolve(dirname(a.importer), a.path)}.ts`;
            return target === UNDERLAY_MODULE ? { path: target, namespace: "no-underlays" } : undefined;
          });
          b.onLoad({ filter: /.*/, namespace: "no-underlays" }, () => ({
            contents:
              'export function drawPdfUnderlays() { throw new Error("The library does not draw placed drawings"); }\n' +
              "export const UNDERLAY_PX_PER_MM = 150 / 25.4;\n",
            loader: "js",
          }));
          b.onResolve({ filter: /^jspdf$/ }, () => ({ path: Bun.resolveSync("jspdf", DESKTOP_SRC) }));
          // The fonts (`?inline` in Vite): data URLs.
          b.onResolve({ filter: /\?inline$/ }, (a) => ({
            path: resolve(dirname(a.importer), a.path.replace(/\?inline$/, "")),
            namespace: "inline",
          }));
          b.onLoad({ filter: /.*/, namespace: "inline" }, (a) => {
            inlined.push(a.path);
            const data = readFileSync(a.path).toString("base64");
            return { contents: `export default ${JSON.stringify(`data:font/ttf;base64,${data}`)};`, loader: "js" };
          });
        },
      },
    ],
  });
  if (!result.success) throw new AggregateError(result.logs, "The sheet's bundle failed to build");
  let js = await result.outputs[0].text();
  if (/import\.meta/.test(js)) throw new Error("The sheet's bundle uses import.meta, which a script cannot");
  js = `/* cSlope's result sheet (packages/render): built by \`bun packages/render/scripts/build.ts\`; do not edit. */\n${js}`;
  const inputs = Object.keys(result.metafile!.inputs)
    .filter((p) => !p.includes("node_modules") && !p.includes(":"))
    .map((p) => repoPath(resolve(process.cwd(), p)));
  const sources = [
    ...new Set([...inputs, ...inlined.map(repoPath), "packages/render/scripts/bundle.ts", "packages/render/scripts/build.ts", "packages/render/scripts/source-hash.ts"]),
  ].sort();
  const jspdf = jspdfVersion();
  return {
    js,
    info: { sourceHash: sourceHash(REPO, sources, jspdf), bundleSha256: sha256(js), bytes: Buffer.byteLength(js), jspdf, sources },
  };
}
