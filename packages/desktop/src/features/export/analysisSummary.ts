import {
  SAFETY_CLASS_GAMMA_D,
  MATERIAL_MODEL_LABELS,
  WATER_UNIT_WEIGHT,
  suctionAngle,
  type AnalysisOptions,
  type AnalysisResult,
  type MaterialModel,
  type PartialFactors,
} from "@cslope/engine";
import type {
  AnalysisLimitsState,
  MaterialRow,
  ModelOrientation,
  ModelEarlierStage,
  ModelWaternet,
  PiezometricLineState,
  PileRow,
  ReinforcementRow,
  UdlExcessPorePressure,
} from "../../store/types";
import { mainPiezoLine } from "../../utils/piezo";
import {
  closestPairWarning,
  customSurfaceGeometryText,
  customSurfaceName,
  customSurfaceValueText,
  discardedBySizeText,
  surfaceCountText,
  crackText,
} from "../../utils/result-summary";

/**
 * What an analysis was run with and what it found, as text for the summary
 * page of the PDF report: enough for a checker to repeat the calculation
 * (Eurocode 7, EN 1997-1 2.8: the report states the data, the assumptions
 * and the calculation method).
 */

export interface SummaryRow {
  label: string;
  value: string;
}

export interface SummarySection {
  title: string;
  rows?: SummaryRow[];
  table?: { header: string[]; rows: string[][] };
  note?: string;
}

export interface AnalysisSummaryInput {
  result: AnalysisResult;
  options: AnalysisOptions;
  analysisLimits: AnalysisLimitsState;
  orientation: ModelOrientation;
  piezometricLine: PiezometricLineState;
  materials: MaterialRow[];
  udls: {
    x1: number;
    x2: number;
    magnitude: number;
    direction?: "vertical" | "normal";
    excessPorePressure?: UdlExcessPorePressure[];
  }[];
  lineLoads: { x: number; magnitude: number; angle?: number; y?: number }[];
  reinforcements?: ReinforcementRow[];
  piles?: PileRow[];
  customPlanesOnly?: boolean;
  customSurfaceCount?: number;
  /** Pore pressure from head and reference lines (imported). */
  waternet?: ModelWaternet;
  /** An earlier construction stage (imported). */
  earlierStage?: ModelEarlierStage;
}

/** A number as typed: up to four decimals, no trailing zeros. */
export function fmt(v: number | undefined | null): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return "-";
  if (Math.abs(v) < 1e-12) return "0";
  return Number(v.toFixed(4)).toString();
}

/**
 * A computed length or coordinate in metres (a surface the analysis found),
 * to 0.01 m: more digits suggest a precision the search does not have.
 */
function fmtM(v: number | undefined | null): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return "-";
  return Number(v.toFixed(2)).toString();
}

const INTERSLICE_LABELS: Record<string, string> = {
  constant: "constant (Spencer)",
  "half-sine": "half-sine",
  "clipped-sine": "clipped sine",
  trapezoidal: "trapezoidal",
  "data-point-specified": "specified by data points",
};

/** A number as typed, with a real minus sign. */
export function signed(v: number | undefined | null): string {
  return fmt(v).replace(/^-(?=\d)/, "−");
}

/** The method as a reader would cite it. */
export function methodText(options: AnalysisOptions): string {
  switch (options.method) {
    case "Bishop":
      return "Bishop simplified (moment equilibrium)";
    case "Janbu":
      return options.janbuCorrection
        ? "Janbu simplified (force equilibrium), with correction factor f0"
        : "Janbu simplified (force equilibrium), without correction factor";
    case "Morgenstern-Price": {
      const fn = options.intersliceFunction ?? "half-sine";
      return `Morgenstern-Price (complete equilibrium), interslice function ${INTERSLICE_LABELS[fn] ?? fn}`;
    }
  }
}

/** The factor and what it means: on design values it is an over-design factor. */
export function fosLabel(partialFactors: PartialFactors | null | undefined): string {
  return partialFactors ? "Over-design factor (design values)" : "Minimum factor of safety";
}

/** Characteristic strength of a material model, in words. */
export function strengthText(model: MaterialModel): string {
  return strengthWithoutSuction(model) + suctionText(model) + bBarText(model) + aboveWaterText(model);
}

/** The strength above the water line when it differs (`aboveWater`), in words, or "". */
function aboveWaterText(model: MaterialModel): string {
  const above = model.aboveWater;
  if (!above) return "";
  return `; above the water line ${MATERIAL_MODEL_LABELS[above.kind]}, ${strengthParametersText(above)}`;
}

/** The strength parameters of a model alone (with suction), in words. */
export function strengthParametersText(model: MaterialModel): string {
  return strengthWithoutSuction(model) + suctionText(model);
}

/** Excess pore pressure from fills (B̄, fill weight), in words, or "". */
function bBarText(model: MaterialModel): string {
  let s = "";
  if (model.bBar !== undefined) s += `; excess pore pressure B̄ = ${fmt(model.bBar)} × vertical stress of the fill above`;
  if (model.bBarLoad) s += "; fill (its weight raises the pore pressure below, B̄)";
  if (model.ru !== undefined) s += `; pore pressure ratio rᵤ = ${fmt(model.ru)}`;
  return s;
}

/** Strength from suction above the water line (φb), in words, or "". */
function suctionText(model: MaterialModel): string {
  const phiB = suctionAngle(model);
  if (!(phiB > 0)) return "";
  const cap = (model as { maxSuction?: number }).maxSuction;
  return `; suction above the water line, φb = ${fmt(phiB)}°${cap !== undefined ? `, at most ${fmt(cap)} kPa` : ""}`;
}

function strengthWithoutSuction(model: MaterialModel): string {
  const cutoff = (m: { suMax?: number }, rate: number | undefined) =>
    m.suMax === undefined ? "" : `, ${(rate ?? 0) < 0 ? "minimum" : "maximum"} ${fmt(m.suMax)} kPa`;
  const aniso = (a: [number, number][] | undefined) =>
    a && a.length ? `; anisotropic, ${a.map(([al, f]) => `${fmt(f)} at α = ${fmt(al)}°`).join(", ")}` : "";
  switch (model.kind) {
    case "mohr-coulomb": {
      const c = model.cFactor ? `${fmt(model.cohesion)} × ${fmt(model.cFactor)}` : fmt(model.cohesion);
      let s = `c' = ${c} kPa, φ' = ${fmt(model.frictionAngle)}°`;
      if (model.cohesionRateOfChange) {
        s += `, c' + ${fmt(model.cohesionRateOfChange)} kPa/m below y = ${fmt(model.cohesionRefDepth ?? 0)} m`;
      }
      if (model.cFactor) {
        s += `; combined, limited by Su = ${fmt(model.cohesionUndrained ?? model.cohesion)} kPa`;
      }
      if (model.drawdownStrength) {
        s += `; drawdown strength (R envelope) cR = ${fmt(model.drawdownStrength.cohesion)} kPa, φR = ${fmt(model.drawdownStrength.frictionAngle)}°`;
      }
      return s;
    }
    case "undrained": {
      let s = `Su = ${fmt(model.undrainedShearStrength)} kPa`;
      if (model.suRateOfChange) {
        s += `, + ${fmt(model.suRateOfChange)} kPa/m below y = ${fmt(model.suRefDepth ?? 0)} m`;
      }
      return s + cutoff(model, model.suRateOfChange) + aniso(model.anisotropy);
    }
    case "s-f-depth": {
      const from = model.depthReference === "layer-top" ? "the layer top" : "the ground";
      return (
        `Su = ${fmt(model.suRef)} kPa at ${fmt(model.depthRef)} m below ${from}, ` +
        `${fmt(model.rate)} kPa/m with depth` +
        cutoff(model, model.rate) +
        aniso(model.anisotropy) +
        (model.drainedCohesion !== undefined && model.drainedFrictionAngle !== undefined
          ? `; combined with c' = ${fmt(model.drainedCohesion)} kPa, ${fmt(model.drainedCohesionRate ?? 0)} kPa/m with the same depth, φ' = ${fmt(model.drainedFrictionAngle)}°`
          : "")
      );
    }
    case "s-f-datum":
      return (
        `Su = ${fmt(model.suRef)} kPa at y = ${fmt(model.yRef)} m, ` +
        `${fmt(model.rate)} kPa/m below` +
        cutoff(model, model.rate) +
        aniso(model.anisotropy)
      );
    case "anisotropic-function":
      return (
        `c' = ${fmt(model.cohesion)} kPa, φ' = ${fmt(model.frictionAngle)}°, ` +
        `modified with base inclination (${model.modifierFunction.length} points)`
      );
    case "spatial-mohr-coulomb":
      return `c', φ' and γ interpolated (${model.interpolation ?? "idw"}) from ${model.dataPoints.length} points`;
    case "lime-cement-columns": {
      let s =
        `soil Su = ${fmt(model.soilSu)} kPa` +
        (model.suRateOfChange
          ? ` + ${fmt(model.suRateOfChange)} kPa/m below y = ${fmt(model.suRefDepth ?? 0)} m`
          : "") +
        cutoff(model, model.suRateOfChange) +
        `; columns Su = ${fmt(model.columnSu)} kPa, area ratio ${fmt(model.areaRatio)}`;
      if (model.columnCohesion !== undefined && model.columnFrictionAngle !== undefined) {
        s += `, drained c' = ${fmt(model.columnCohesion)} kPa, φ' = ${fmt(model.columnFrictionAngle)}°`;
      }
      return s;
    }
    case "hoek-brown":
      if (model.mb !== undefined && model.s !== undefined) {
        return `σci = ${fmt(model.ucs)} kPa, mb = ${fmt(model.mb)}, s = ${fmt(model.s)}, a = ${fmt(model.a ?? 0.5)} (Hoek-Brown, parameters given directly)`;
      }
      return `σci = ${fmt(model.ucs)} kPa, GSI = ${fmt(model.gsi)}, mi = ${fmt(model.mi)}, D = ${fmt(model.disturbance ?? 0)} (generalized Hoek-Brown)`;
    case "shansep": {
      const anisotropy = aniso(model.anisotropy);
      const min = model.suMin ? `, at least ${fmt(model.suMin)} kPa` : "";
      if (model.suByStress && model.suByStress.length > 0) {
        return `Su against σ'v (SHANSEP), ${model.suByStress.map(([sv, su]) => `${fmt(su)} kPa at ${fmt(sv)} kPa`).join(", ")}${min}${anisotropy}`;
      }
      // The stress history replaces OCR (as in the engine: the earlier
      // stage, then POP, then σ'y).
      const ocr = model.yieldFromEarlierStage
        ? `OCR = σ'y/σ'v, σ'y from the earlier stage${model.pop ? ` + POP ${fmt(model.pop)} kPa` : ""}`
        : model.pop !== undefined
          ? `OCR = (σ'v + POP)/σ'v, POP = ${fmt(model.pop)} kPa`
          : model.yieldStress !== undefined
            ? `OCR = σ'y/σ'v, σ'y = ${fmt(model.yieldStress)} kPa`
            : model.ocrByElevation && model.ocrByElevation.length > 0
              ? `OCR against elevation, ${model.ocrByElevation.map(([y, o]) => `${fmt(o)} at y = ${fmt(y)} m`).join(", ")}`
              : `OCR = ${fmt(model.ocr ?? 1)}`;
      return `Su = σ'v · S · OCR^m (SHANSEP), S = ${fmt(model.ratio)}, m = ${fmt(model.exponent ?? 0.8)}, ${ocr}${min}${anisotropy}`;
    }
    case "shear-normal":
      return `τ against σ'n, ${model.points.map(([sn, tau]) => `${fmt(tau)} kPa at ${fmt(sn)} kPa`).join(", ")}`;
    case "high-strength":
      return "not sheared (surfaces through it are skipped)";
    case "impenetrable":
      return "impenetrable (surfaces do not enter)";
  }
}

function unitWeightText(model: MaterialModel): string {
  return model.unitWeightSat !== undefined && model.unitWeightSat !== model.unitWeight
    ? `${fmt(model.unitWeight)} / ${fmt(model.unitWeightSat)}`
    : fmt(model.unitWeight);
}

function directionText(d: ModelOrientation): string {
  return d === "ltr" ? "towards +x (right)" : "towards -x (left)";
}

function countByType(items: { type: string }[]): string {
  const counts = new Map<string, number>();
  for (const it of items) counts.set(it.type, (counts.get(it.type) ?? 0) + 1);
  return [...counts].map(([t, n]) => `${n} ${t}`).join(", ");
}

export function buildAnalysisSummary(input: AnalysisSummaryInput): SummarySection[] {
  const { result, options, piezometricLine: piezo } = input;
  const pf = options.partialFactors ?? null;
  const cs = result.criticalSurface;
  const sections: SummarySection[] = [];

  // ── Result ──
  const res: SummaryRow[] = [
    { label: fosLabel(pf), value: Number.isFinite(result.minFOS) ? result.minFOS.toFixed(3) : "-" },
    { label: "Method", value: methodText(options) },
  ];
  if (cs) {
    res.push({
      label: "Critical surface",
      value: cs.composite
        ? `composite circle, center (${fmtM(cs.cx)}, ${fmtM(cs.cy)}) m, radius ${fmtM(cs.radius)} m, along the firm base where it reaches it`
        : cs.points
        ? `non-circular, ${cs.points.length} points`
        : `circle, center (${fmtM(cs.cx)}, ${fmtM(cs.cy)}) m, radius ${fmtM(cs.radius)} m`,
    });
    res.push({
      label: "Entry / exit",
      value: `(${fmtM(cs.entryPoint[0])}, ${fmtM(cs.entryPoint[1])}) / (${fmtM(cs.exitPoint[0])}, ${fmtM(cs.exitPoint[1])}) m`,
    });
    const crack = crackText(cs);
    if (crack) res.push({ label: "Tension crack", value: crack });
  }
  const direction = result.slidingDirection ?? input.orientation;
  res.push({ label: "Sliding direction", value: directionText(direction) });
  if (result.slidingDirection) {
    res.push({
      label: "Other direction",
      value:
        result.otherDirectionMinFOS == null
          ? "no valid surface"
          : `${result.otherDirectionMinFOS.toFixed(3)} (automatic search limits)`,
    });
  }
  res.push({ label: "Surfaces analyzed", value: surfaceCountText(result) });
  if (result.nonConvergedSurfaces) {
    res.push({ label: "Not converged", value: `${result.nonConvergedSurfaces} surfaces (no factor)` });
  }
  if (result.discardedBySize) {
    res.push({ label: "Below minimum size", value: discardedBySizeText(result.discardedBySize) });
  }
  // The custom search planes of the run, each with its factor or why it has none.
  (result.customSurfaces ?? []).forEach((c, i) => {
    res.push({
      label: customSurfaceName(i),
      value: c.surface ? `${customSurfaceValueText(c)} (${customSurfaceGeometryText(c)})` : customSurfaceValueText(c),
    });
  });
  const closestPair = closestPairWarning(cs);
  if (closestPair) {
    res.push({ label: "Warning", value: closestPair });
  } else if (cs && cs.converged === false) {
    res.push({ label: "Warning", value: "The critical surface did not converge within the iteration limit" });
  }
  for (const w of result.warnings ?? []) res.push({ label: "Warning", value: w.message });
  sections.push({ title: "Result", rows: res });

  // ── 3D effects (SGI) ──
  if (result.sgi3d) {
    const g = result.sgi3d, c = g.critical;
    sections.push({
      title: "3D effects (SGI Vägledning 8)",
      rows: [
        { label: "F3D", value: g.factorOfSafety.toFixed(3) },
        ...(g.capped ? [{ label: "F3D without the limit", value: g.f3dUncapped.toFixed(3) }] : []),
        { label: "Limit of F3D", value: g.options.capF3D ? "1.25 × F2D,krit,min" : "none" },
        { label: "Stage length L", value: `${fmt(g.options.length)} m` },
        {
          label: "Adjacent stability",
          value: g.options.overstrongF2D != null
            ? `finite, F2D,överstark,min = ${fmt(g.options.overstrongF2D)} (eq. 2-4)`
            : "infinitely overstrong (eq. 2-1)",
        },
        { label: "F2D,krit,min", value: g.f2dCritical.toFixed(3) },
        { label: "Its surface", value: `center (${fmtM(c.cx)}, ${fmtM(c.cy)}), R = ${fmtM(c.radius)} m; F2D = ${c.f2d.toFixed(3)}, FP = ${c.fp.toFixed(3)}` },
        { label: "ME, end face", value: `${fmt(c.drivingMoment)} kNm/m; A = ${fmt(c.endFaceArea)} m², ∫cu r dA = ${fmt(c.endFaceMoment)} kNm` },
        ...(g.options.excludeMaterials.length ? [{ label: "Not in the end faces", value: g.options.excludeMaterials.join(", ") }] : []),
        ...g.warnings.map((w) => ({ label: "Warning", value: w })),
      ],
      note:
        "F_P = F_2D + 2 ∫c_u r dA / (L M_E) (eq. 2-3) over the end faces' cohesive soil (undrained, without anisotropy; design values with partial factors), " +
        "F_3D = F_2D + k · 0.75 (F_P − F_2D) with k = 1 (eq. 2-1) or 1 − F_2D,krit,min / F_2D,överstark,min (eq. 2-4), the smallest over the circular surfaces.",
    });
  } else if (result.sgi3dError) {
    sections.push({ title: "3D effects (SGI Vägledning 8)", rows: [{ label: "Not computed", value: result.sgi3dError }] });
  }

  // ── Search ──
  const lim = input.analysisLimits;
  const search: SummaryRow[] = [];
  if (input.customPlanesOnly) {
    search.push({ label: "Surfaces", value: `custom surfaces only (${input.customSurfaceCount ?? 0})` });
  } else {
    const block = options.searchMethod === "block";
    const angle = (r: [number, number] | null | undefined, rankine: string) =>
      r ? (r[0] === r[1] ? `${fmt(r[0])}°` : `${fmt(r[0])}–${fmt(r[1])}°`) : rankine;
    search.push({
      label: "Surfaces",
      value:
        (block ? "block search" : "circular search") +
        (options.nonCircularOptimization
          ? block
            ? ", best block surfaces optimized as non-circular surfaces"
            : ", best circles optimized as non-circular surfaces"
          : "") +
        (input.customSurfaceCount ? `, and ${input.customSurfaceCount} custom surfaces` : ""),
    });
    if (block) {
      search.push({
        label: "Block end angles",
        value:
          `upslope ${angle(options.blockActiveAngle, "45° + φ/2")}, ` +
          `downslope ${angle(options.blockPassiveAngle, "45° − φ/2")}`,
      });
    }
    search.push({
      label: "Search limits",
      value: lim.enabled
        ? `entry x ${fmt(Math.min(lim.entryLeftX, lim.entryRightX))} to ${fmt(Math.max(lim.entryLeftX, lim.entryRightX))} m, ` +
          `exit x ${fmt(Math.min(lim.exitLeftX, lim.exitRightX))} to ${fmt(Math.max(lim.exitLeftX, lim.exitRightX))} m`
        : "automatic",
    });
    search.push({
      label: "Trial surfaces",
      value:
        `${options.iterations}` +
        (options.refinedIterations ? ` + ${options.refinedIterations} refined` : ""),
    });
    search.push({ label: "Both directions", value: options.bothDirections ? "yes" : "no" });
    search.push({
      label: "Composite surfaces",
      value:
        options.compositeSurfaces === false
          ? "no (circles only)"
          : options.compositeBase
            ? "yes, along bedrock and the model base"
            : "yes, along bedrock",
    });
  }
  search.push({ label: "Slices", value: `${options.slices}` });
  search.push({
    label: "Convergence",
    value: `tolerance ${fmt(options.tolerance)}, at most ${options.maxIterations} iterations`,
  });
  if (options.minFailureDist) {
    search.push({ label: "Minimum entry-exit distance", value: `${fmt(options.minFailureDist)} m` });
  }
  if (options.maxEntryAngle) {
    search.push({ label: "Largest entry angle", value: `${fmt(options.maxEntryAngle)}°` });
  }
  if (options.maxExitAngle) {
    search.push({ label: "Largest exit angle", value: `${fmt(options.maxExitAngle)}°` });
  }
  if (options.minSlipDepth) {
    search.push({ label: "Minimum slip depth", value: `${fmt(options.minSlipDepth)} m` });
  }
  search.push({
    label: "Minimum slip area",
    value: options.minSlipArea ? `${fmt(options.minSlipArea)} m²` : "none",
  });
  sections.push({ title: "Search", rows: search });

  // ── Water ──
  const water: SummaryRow[] = [];
  // The lines the analysis uses (see buildSlopeDTOFromModel): those with
  // two points or more; the main line among them.
  const lines = piezo.lines.filter((l) => l.coordinates.length >= 2);
  const main = mainPiezoLine({ lines, mainLineId: piezo.mainLineId });
  if (lines.length === 0) {
    water.push({ label: "Piezometric lines", value: input.waternet ? "none" : "none (no pore pressure)" });
  } else {
    water.push({ label: "Piezometric lines", value: lines.map((l) => l.name).join(", ") });
    if (lines.length > 1 && main) {
      water.push({ label: "Main line", value: `${main.name} (materials without a line of their own)` });
    }
    water.push({
      label: "Pore pressure",
      value:
        options.porePressureHead === "phreatic-correction"
          ? "vertical head × cos²θ (phreatic correction)"
          : "vertical head below the line",
    });
    const suction = input.materials.filter((m) => suctionAngle(m.model) > 0);
    if (suction.length > 0) {
      water.push({
        label: "Suction",
        value:
          `above the line the pore pressure is negative, u = −γw × head (the same head as below it); ` +
          `(−u)·tan φb adds to c' in ${suction.map((m) => m.name).join(", ")}`,
      });
    }
    water.push({
      label: "Water above ground",
      value:
        piezo.freeWater !== false
          ? "free water: its weight acts on the ground (from the line of the material at the ground)"
          : "line clipped to the ground",
    });
  }
  const before = piezo.rapidDrawdown?.waterBefore;
  if (before && before.length >= 2) {
    const undrained = input.materials.filter((m) => m.model.kind === "mohr-coulomb" && m.model.drawdownStrength);
    const ys = before.map((p) => p[1]);
    water.push({
      label: "Rapid drawdown",
      value:
        "three-stage analysis (Duncan, Wright & Wong 1990): the piezometric lines above are the water after drawdown; " +
        (undrained.length > 0
          ? `${undrained.map((m) => m.name).join(", ")} ${undrained.length === 1 ? "does not drain and takes the undrained strength from its" : "do not drain and take the undrained strength from their"} ` +
            "drawdown strength (R envelope, cR, φR) at the consolidation stresses before drawdown (the drained strength where lower); the other materials drain"
          : "no material has a drawdown strength (R envelope, cR, φR), so all drain"),
    });
    water.push({
      label: "Water before drawdown",
      value: ys.every((y) => y === ys[0])
        ? `level y = ${fmt(ys[0])} m, x ${fmt(before[0][0])} to ${fmt(before[before.length - 1][0])} m`
        : `line of ${before.length} points, ${before.map(([x, y]) => `(${fmt(x)}, ${fmt(y)})`).join(", ")}`,
    });
  }
  if (input.waternet) {
    const heads = input.waternet.headLines.length;
    const refs = input.waternet.referenceLines.length;
    water.push({
      label: "Head and reference lines",
      value:
        `pore pressure from ${heads} head line${heads === 1 ? "" : "s"} and ${refs} reference line${refs === 1 ? "" : "s"} ` +
        "for all materials, instead of the piezometric lines (which still give the phreatic level)",
    });
  }
  water.push({ label: "Unit weight of water", value: `${options.waterUnitWeight ?? WATER_UNIT_WEIGHT} kN/m³` });
  if (options.tensionCrackAuto || options.tensionCrackDepth || options.tensionCrackAngle) {
    const parts = [
      ...(options.tensionCrackAuto
        ? [
            options.tensionCrackStrength === "developed"
              ? "Rankine depth from the soil at each entry, with developed strength (c/F, tan φ/F)"
              : "Rankine depth from the soil at each entry",
          ]
        : options.tensionCrackDepth
          ? [`${fmt(options.tensionCrackDepth)} m deep`]
          : []),
      ...(options.tensionCrackAngle ? [`where the base is no steeper than ${fmt(options.tensionCrackAngle)}°`] : []),
    ];
    water.push({ label: "Tension crack", value: parts.join("; the further from the entry, ") });
    water.push({
      label: "Water in crack",
      value: `${fmt((options.tensionCrackWater ?? 0) * 100)} % of the crack depth`,
    });
  } else {
    water.push({ label: "Tension crack", value: "none" });
  }
  sections.push({ title: "Water and tension crack", rows: water });

  // ── Partial factors ──
  if (pf) {
    sections.push({
      title: "Partial factors",
      rows: [
        { label: "γcu (undrained strength)", value: fmt(pf.cu) },
        { label: "γc' (effective cohesion)", value: fmt(pf.cohesion) },
        { label: "γφ' (on tan φ')", value: fmt(pf.tanPhi) },
        { label: "γQ (variable loads)", value: fmt(pf.variableLoad) },
        ...(pf.basis
          ? [{
              label: "Basis (Swedish practice)",
              value:
                `safety class ${pf.basis.safetyClass} (γd = ${fmt(SAFETY_CLASS_GAMMA_D[pf.basis.safetyClass])}), ` +
                `γcu = 1.5/η with η = ${fmt(pf.basis.etaCu)}, γc' = γφ' = 1.3/η with η = ${fmt(pf.basis.etaDrained)}, ` +
                `γQ = ${fmt(pf.basis.variableLoadBase)}·γd = ${fmt(pf.variableLoad)}`,
            }]
          : []),
      ],
      note:
        "Strengths are divided and variable loads multiplied by the factors. The factor is the " +
        "over-design factor on design values: 1.0 or more satisfies the design. The material " +
        "values in this summary are characteristic.",
    });
  } else {
    sections.push({
      title: "Partial factors",
      rows: [{ label: "Values", value: "characteristic (no partial factors)" }],
    });
  }

  // ── Materials ──
  const lineName = (m: MaterialRow): string => {
    if (lines.length === 0) return "-";
    const own = lines.find((l) => l.id === piezo.materialAssignment[m.id]);
    return (own ?? main)?.name ?? "-";
  };
  sections.push({
    title: "Materials (characteristic values)",
    table: {
      header: ["Name", "Model", "γ / γsat (kN/m³)", "Strength", "Water line"],
      rows: input.materials.map((m) => [
        m.name,
        MATERIAL_MODEL_LABELS[m.model.kind],
        unitWeightText(m.model),
        strengthText(m.model),
        lineName(m),
      ]),
    },
    ...(input.earlierStage
      ? {
          note:
            "The model has an earlier construction stage: SHANSEP materials with the yield stress from the " +
            "earlier stage take it from that stage's effective vertical stress.",
        }
      : {}),
  });

  // ── Loads and structures ──
  const materialName = new Map(input.materials.map((m) => [m.id, m.name]));
  const excessText = (entries: UdlExcessPorePressure[] | undefined): string => {
    const known = (entries ?? []).filter((e) => materialName.has(e.materialId));
    return known.length > 0
      ? `; not consolidated: ${known.map((e) => `excess pore pressure ${fmt(e.ratio)} × q in ${materialName.get(e.materialId)}`).join(", ")}`
      : "";
  };
  const loads: string[][] = [
    ...input.udls.map((u) => [
      "Distributed load",
      `x ${fmt(Math.min(u.x1, u.x2))} to ${fmt(Math.max(u.x1, u.x2))} m`,
      `${fmt(u.magnitude)} kPa${u.direction === "normal" ? ", normal to the ground" : ""}${excessText(u.excessPorePressure)}`,
    ]),
    ...input.lineLoads.map((l) => {
      const inclined = l.angle !== undefined && Number.isFinite(l.angle) && l.angle !== 0;
      return [
        "Line load",
        inclined && l.y !== undefined && Number.isFinite(l.y) ? `x = ${fmt(l.x)} m, y = ${fmt(l.y)} m` : `x = ${fmt(l.x)} m`,
        `${fmt(l.magnitude)} kN/m${inclined ? `, ${fmt(l.angle)}° from vertical` : ""}`,
      ];
    }),
  ];
  const reinf = input.reinforcements ?? [];
  const piles = input.piles ?? [];
  const kh = options.seismicHorizontal ?? 0;
  const kv = options.seismicVertical ?? 0;
  const seismic = (Number.isFinite(kh) && kh !== 0) || (Number.isFinite(kv) && kv !== 0);
  if (loads.length > 0 || reinf.length > 0 || piles.length > 0 || seismic) {
    const rows: SummaryRow[] = [];
    if (seismic) {
      rows.push({
        label: "Seismic (pseudostatic)",
        value: `kh = ${signed(kh)} (+ in the sliding direction), kv = ${signed(kv)} (+ downward)`,
      });
    }
    if (reinf.length > 0) rows.push({ label: "Reinforcement", value: countByType(reinf) });
    if (piles.length > 0) rows.push({ label: "Piles", value: countByType(piles) });
    sections.push({
      title: "Loads and structures",
      ...(loads.length > 0 ? { table: { header: ["Load", "Position", "Magnitude"], rows: loads } } : {}),
      ...(rows.length > 0 ? { rows } : {}),
      ...(pf && loads.length > 0
        ? { note: `Loads are variable and multiplied by γQ = ${fmt(pf.variableLoad)} in the analysis.` }
        : {}),
    });
  }

  return sections;
}
