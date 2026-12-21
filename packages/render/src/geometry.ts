/**
 * The engine's geometry functions the sheet's drawing calls, as an
 * interface. The app's drawing reaches the engine through `engine()` of
 * packages/engine/src/engine.ts (WebAssembly); the library's bundle
 * replaces that module with this one (scripts/build.ts), which answers
 * with the functions the host registers as `globalThis.cslopeGeometry`:
 * in the Python library the Rust engine's own functions
 * (crates/cslope-py/src/sheet.rs). Same Rust code, same answers.
 *
 * A function the drawing calls that is not here throws, naming it, so a
 * new call into the engine fails the library's tests instead of drawing
 * something else.
 */

/** A face of the slope cut by the material boundaries (closed rings of [x, y]). */
export interface RegionFace {
  outer: [number, number][];
  holes: [number, number][][];
}

/** What the drawing needs of the engine: the WebAssembly exports of the same names. */
export interface SheetGeometry {
  calculate_polygon_area: (x: number[], y: number[]) => number;
  get_y_at_x_strict: (lineX: number[], lineY: number[], x: number) => number;
  is_point_in_polygon: (px: number, py: number, polyX: number[], polyY: number[]) => boolean;
  polygonize_regions: (px: number[], py: number[], lines: [number, number][][]) => RegionFace[];
  suction_angle: (model: unknown) => number;
}

const NAMES: (keyof SheetGeometry)[] = [
  "calculate_polygon_area",
  "get_y_at_x_strict",
  "is_point_in_polygon",
  "polygonize_regions",
  "suction_angle",
];

let geometry: SheetGeometry | undefined;

function host(): SheetGeometry {
  const g = (globalThis as { cslopeGeometry?: Partial<SheetGeometry> }).cslopeGeometry;
  const missing = NAMES.filter((n) => typeof g?.[n] !== "function");
  if (!g || missing.length > 0) {
    throw new Error(`The sheet's geometry functions are not registered: ${missing.join(", ")}`);
  }
  return g as SheetGeometry;
}

/** `engine()` of the bundle: the host's geometry functions, and an error for any other. */
export function engine(): SheetGeometry {
  geometry ??= new Proxy(host(), {
    get(target, name) {
      if (typeof name === "string" && !NAMES.includes(name as keyof SheetGeometry)) {
        throw new Error(`The sheet's drawing called the engine's ${name}, which the library does not provide`);
      }
      return target[name as keyof SheetGeometry];
    },
  });
  return geometry;
}

const NO_ENGINE = "The sheet's library has no WebAssembly engine; it draws with its host's geometry functions.";

// The rest of engine.ts: never called by the drawing.
export function initEngineSync(): void {
  throw new Error(NO_ENGINE);
}
export function initEngine(): Promise<void> {
  return Promise.reject(new Error(NO_ENGINE));
}
export function engineModule(): never {
  throw new Error(NO_ENGINE);
}
export function isEngineReady(): boolean {
  return true;
}
export function engineEpoch(): number {
  return 1;
}
