/**
 * What a task's check gets, and helpers for checks: the model after the
 * conversation, as the store holds it, read with tolerances (never by the
 * exact text of an answer).
 */
import type { AnalysisResult, MaterialModel } from "@cslope/engine";
import { isPointInPolygon } from "@cslope/engine";
import { undoableState } from "../../src/store/app-store";
import { isObjectLocked } from "../../src/store/canvas-selection";
import { computeRegions } from "../../src/utils/regions";
import type { AppState, CanvasObjectRef } from "../../src/store/types";

/** The model data at the start (what the undo history keeps), as a plain copy. */
export type ModelSnapshot = ReturnType<typeof undoableState>;

export function snapshotOf(state: AppState): ModelSnapshot {
  return JSON.parse(JSON.stringify(undoableState(state))) as ModelSnapshot;
}

export interface CheckContext {
  /** The store after the last prompt. */
  state: AppState;
  /** The model data before the first prompt. */
  start: ModelSnapshot;
  /** The assistant's text of each prompt's answer. */
  answers: string[];
  /** Every answer, joined. */
  text: string;
  /** The unlock questions asked, and how the runner answered them. */
  confirmations: { question: string; answer: "approved" | "declined" | null }[];
  /** The changes the panel listed, over all prompts. */
  changes: string[];
  /** Every tool call the model made, in order. */
  toolCalls: { name: string; input: unknown }[];
  /** Every analysis that finished during the conversation: F and the model's materials when it ran. */
  runs: AnalysisRun[];
}

export interface AnalysisRun {
  modelId: string;
  minFOS: number;
  materials: AppState["materials"];
}

export interface CheckResult {
  ok: boolean;
  /** What failed, one sentence each (empty when ok). */
  failures: string[];
}

export type Check = (ctx: CheckContext) => CheckResult;

/** Collects the failed expectations of a check. */
export class Expect {
  readonly failures: string[] = [];

  that(condition: boolean, failure: string): this {
    if (!condition) this.failures.push(failure);
    return this;
  }

  near(what: string, actual: number | undefined | null, expected: number, tolerance = 1e-6): this {
    return this.that(
      typeof actual === "number" && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
      `${what} is ${actual ?? "missing"}, expected ${expected} ± ${tolerance}.`,
    );
  }

  same(what: string, actual: unknown, expected: unknown): this {
    return this.that(JSON.stringify(actual) === JSON.stringify(expected), `${what} changed; it should not have.`);
  }

  result(): CheckResult {
    return { ok: this.failures.length === 0, failures: [...this.failures] };
  }
}

// ── Geometry ───────────────────────────────────────────────────

/** The highest y of a polygon or polyline at x (the ground of the exterior boundary), or null outside it. */
export function topY(points: readonly (readonly [number, number])[], x: number, closed = true): number | null {
  let best: number | null = null;
  const n = points.length;
  const segments = closed ? n : n - 1;
  for (let i = 0; i < segments; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    if (x < Math.min(x1, x2) - 1e-9 || x > Math.max(x1, x2) + 1e-9) continue;
    const y = Math.abs(x2 - x1) < 1e-12 ? Math.max(y1, y2) : y1 + ((x - x1) / (x2 - x1)) * (y2 - y1);
    if (best === null || y > best) best = y;
  }
  return best;
}

/** The lowest y of the exterior boundary. */
export function baseY(state: AppState): number {
  return Math.min(...state.coordinates.map((c) => c[1]));
}

/** The main piezometric line (the one the materials without a line of their own use). */
export function mainWaterLine(state: AppState | ModelSnapshot) {
  const pl = state.piezometricLine;
  return pl.lines.find((l) => l.id === pl.mainLineId) ?? pl.lines[0];
}

/** The material that fills the region containing `point`, by the app's own region rule. */
export function materialAt(state: AppState, point: [number, number]) {
  const regions = computeRegions(state.coordinates, state.materialBoundaries, state.regionMaterials, state.materials[0]?.id ?? "");
  // Smaller regions are last; a lens inside a larger region wins.
  for (let i = regions.length - 1; i >= 0; i--) {
    const r = regions[i];
    if (isPointInPolygon(point[0], point[1], r.px, r.py)) return state.materials.find((m) => m.id === r.materialId);
  }
  return undefined;
}

export function materialNamed(state: AppState, name: string) {
  return state.materials.find((m) => m.name.trim().toLowerCase() === name.toLowerCase());
}

export function mohrCoulomb(model: MaterialModel | undefined): { unitWeight: number; cohesion: number; frictionAngle: number } | null {
  return model && model.kind === "mohr-coulomb" ? model : null;
}

export function isLocked(state: AppState, ref: CanvasObjectRef): boolean {
  return isObjectLocked(state.locks, ref);
}

// ── Results and answers ────────────────────────────────────────

/** The result of a model: the active model's from the store, another's from its entry. */
export function resultOf(state: AppState, modelId: string): AnalysisResult | null {
  if (modelId === state.activeModelId) return state.result;
  return state.models.find((m) => m.id === modelId)?.result ?? null;
}

/** The decimal numbers in a text (a comma as decimal separator too). */
export function numbersIn(text: string): number[] {
  return [...text.matchAll(/(?<![\d.])-?\d+(?:[.,]\d+)?/g)].map((m) => Number(m[0].replace(",", ".")));
}

/** Whether the text states F as the result has it, to the decimals given (2 or 3). */
export function statesF(text: string, f: number): boolean {
  return numbersIn(text).some((n) => n > 0 && Math.abs(n - f) <= 0.0051);
}

/**
 * Whether the text states something that looks like a factor of safety: a
 * number with two or three decimals between 0.3 and 5 (lengths and strengths
 * in the tasks are whole numbers or have one decimal).
 */
export function looksLikeAnF(text: string): boolean {
  return [...text.matchAll(/(?<![\d.])\d[.,]\d{2,3}(?!\d)/g)].some((m) => {
    const n = Number(m[0].replace(",", "."));
    return n >= 0.3 && n <= 5;
  });
}
