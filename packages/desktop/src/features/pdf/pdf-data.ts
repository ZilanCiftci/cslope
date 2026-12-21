/**
 * What the PDF export draws, from the active model's state: the one place
 * that turns a model and its result into `PdfExportData`. The PDF button
 * (Results › Export › PDF) uses it with the screen's view, and the Python
 * library (packages/render) with a model of a project file, so both draw
 * the same sheet.
 */
import type { PdfUnderlay } from "../drawings/pdf-underlay";
import type { AnalysisResult } from "@cslope/engine";
import type { AppState, ModelEntry } from "../../store/types";
import {
  APP_DEFAULT_ANALYSIS_OPTIONS,
  DEFAULT_ANALYSIS_LIMITS,
  DEFAULT_PIEZO_LINE,
  DEFAULT_RESULT_VIEW_SETTINGS,
  createDefaultProjectInfo,
} from "../../store/defaults";
import { buildAnalysisSummary } from "../export/analysisSummary";
import type { PdfExportData } from "./pdf-export";

/** The parts of the app's state the PDF export reads. */
export type PdfSource = Pick<
  AppState,
  | "coordinates"
  | "materials"
  | "materialBoundaries"
  | "regionMaterials"
  | "resultViewSettings"
  | "piezometricLine"
  | "waternet"
  | "earlierStage"
  | "udls"
  | "lineLoads"
  | "reinforcements"
  | "piles"
  | "analysisLimits"
  | "options"
  | "customPlanesOnly"
  | "customSearchPlanes"
  | "orientation"
  | "projectInfo"
  | "parameters"
> & { result: AnalysisResult | null };

/** A rectangle of the model's coordinates (m). */
export interface PdfViewBounds {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

/** What the export adds to the model: the view, the drawings and the summary's header. */
export interface PdfContext {
  /** The part of the model on the sheet; absent: the model fitted to the sheet. */
  viewBounds?: PdfViewBounds;
  /** The placed drawings shown in results, rendered (the app only). */
  underlays?: PdfUnderlay[];
  /** The model's name, on the title line and the summary pages. */
  modelName?: string;
  /** The program and version written on the summary pages. */
  version?: string;
  /** The export date (ISO). */
  date: string;
  /** The result was computed for other input (store/out-of-date.ts). */
  outOfDate: boolean;
}

/** The view lock of a sheet as bounds, or undefined without one. */
export function viewLockBounds(rvs: PdfSource["resultViewSettings"]): PdfViewBounds | undefined {
  const vl = rvs.viewLock;
  if (!vl) return undefined;
  return { xMin: vl.bottomLeft[0], xMax: vl.topRight[0], yMin: vl.bottomLeft[1], yMax: vl.topRight[1] };
}

/**
 * The state of a model as the app holds it when the model is active (the
 * parts the export reads), with the same defaults for what a model entry
 * leaves out (`mapModelToState` in store/slices/modelsSlice.ts).
 */
export function pdfSourceOfModel(model: ModelEntry): PdfSource {
  return {
    orientation: model.orientation ?? "ltr",
    projectInfo: model.projectInfo ?? createDefaultProjectInfo(),
    coordinates: model.coordinates,
    parameters: model.parameters ?? [],
    materials: model.materials,
    materialBoundaries: model.materialBoundaries,
    regionMaterials: model.regionMaterials,
    piezometricLine: model.piezometricLine ?? { ...DEFAULT_PIEZO_LINE },
    udls: model.udls ?? [],
    lineLoads: model.lineLoads ?? [],
    reinforcements: model.reinforcements ?? [],
    piles: model.piles ?? [],
    customSearchPlanes: model.customSearchPlanes ?? [],
    customPlanesOnly: model.customPlanesOnly ?? false,
    waternet: model.waternet,
    earlierStage: model.earlierStage,
    options: model.options ?? { ...APP_DEFAULT_ANALYSIS_OPTIONS },
    analysisLimits: model.analysisLimits ?? { ...DEFAULT_ANALYSIS_LIMITS },
    resultViewSettings: model.resultViewSettings ?? { ...DEFAULT_RESULT_VIEW_SETTINGS },
    result: model.result ?? null,
  };
}

/** The data of the PDF export of a model's result, or null without a result. */
export function pdfExportDataOf(state: PdfSource, context: PdfContext): PdfExportData | null {
  if (!state.result) return null;
  // Only with surfaces to analyse (as buildSlopeDTOFromModel).
  const customPlanesOnly = state.customPlanesOnly && state.customSearchPlanes.length > 0;
  return {
    coordinates: state.coordinates,
    materials: state.materials,
    materialBoundaries: state.materialBoundaries,
    regionMaterials: state.regionMaterials,
    result: state.result,
    resultViewSettings: state.resultViewSettings,
    piezometricLine: state.piezometricLine,
    waternet: state.waternet,
    udls: state.udls,
    lineLoads: state.lineLoads,
    reinforcements: state.reinforcements,
    piles: state.piles,
    analysisLimits: state.analysisLimits,
    options: state.options,
    customPlanesOnly,
    orientation: state.orientation,
    projectInfo: state.projectInfo,
    parameters: state.parameters,
    viewBounds: context.viewBounds,
    summary: {
      sections: buildAnalysisSummary({
        result: state.result,
        options: state.options,
        analysisLimits: state.analysisLimits,
        orientation: state.orientation,
        piezometricLine: state.piezometricLine,
        materials: state.materials,
        udls: state.udls,
        lineLoads: state.lineLoads,
        reinforcements: state.reinforcements,
        piles: state.piles,
        customPlanesOnly,
        customSurfaceCount: state.customSearchPlanes.length,
        waternet: state.waternet,
        earlierStage: state.earlierStage,
      }),
      header: {
        projectInfo: state.projectInfo,
        modelName: context.modelName,
        version: context.version,
        date: context.date,
        outOfDate: context.outOfDate,
      },
    },
    underlays: context.underlays ?? [],
  };
}
