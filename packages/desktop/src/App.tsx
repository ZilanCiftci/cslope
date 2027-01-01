import { useEffect, useRef } from "react";
import { AppShell } from "./AppShell";
import { isElectron } from "./utils/is-electron";
import { MaterialsDialogApp } from "./features/properties/MaterialsDialogApp";
import { MaterialAssignmentDialogApp } from "./features/properties/MaterialAssignmentDialogApp";
import { GeometryDialogApp } from "./features/properties/GeometryDialogApp";
import { InteriorBoundariesDialogApp } from "./features/properties/InteriorBoundariesDialogApp";
import { UdlDialogApp } from "./features/properties/UdlDialogApp";
import { LineLoadsDialogApp } from "./features/properties/LineLoadsDialogApp";
import { ReinforcementDialogApp } from "./features/properties/ReinforcementDialogApp";
import { PiezoDialogApp } from "./features/properties/PiezoDialogApp";
import { ParametersDialogApp } from "./features/properties/ParametersDialogApp";
import { ResultsPlotDialogApp } from "./features/properties/ResultsPlotDialogApp";
import { SensitivityDialogApp } from "./features/sensitivity/SensitivityDialogApp";
import { useSensitivityWindowSync } from "./features/sensitivity/window-sync";
import { useDrawingWindowSync } from "./features/drawings/window-sync";
import { PlaceDrawingDialogApp } from "./features/drawings/PlaceDrawingWindow";
import { ReliabilityDialogApp } from "./features/reliability/ReliabilityDialogApp";
import { useReliabilityWindowSync } from "./features/reliability/window-sync";
import { SearchLimitsDialogApp } from "./features/properties/SearchLimitsDialogApp";
import { CustomSearchPlanesDialogApp } from "./features/properties/CustomSearchPlanesDialogApp";
import { OptionsDialogApp } from "./features/properties/OptionsDialogApp";
import { getAnalysisInputSignature, useAppStore } from "./store/app-store";
import { asDialogEdit } from "./store/undo-coalesce";
import type {
  AppState,
  AnalysisLimitsState,
  AnalysisResult,
  BlockSearchObject,
  CustomSearchPlane,
  LineLoadRow,
  MaterialBoundaryRow,
  MaterialRow,
  ModelEarlierStage,
  ModelEntry,
  ModelOrientation,
  ModelWaternet,
  PiezometricLineState,
  ParameterDef,
  RegionMaterials,
  PileRow,
  ReinforcementRow,
  UdlRow,
} from "./store/types";
import { DIALOG_BODY_SELECTOR, DIALOG_OPENING_MS, naturalDialogHeight, shouldFitDialog, type DialogFit } from "./utils/dialog-height";
import { useSelectionSync } from "./features/canvas/useSelectionSync";

interface LoadsStatePayload {
  udls: UdlRow[];
  lineLoads: LineLoadRow[];
  reinforcements?: ReinforcementRow[];
  piles?: PileRow[];
  parameters?: ParameterDef[];
}

interface PiezoStatePayload {
  piezometricLine: PiezometricLineState;
  coordinates: [number, number][];
  materials: MaterialRow[];
  parameters?: ParameterDef[];
  /** The imported waternet; null: none. Missing: not sent. */
  waternet?: ModelWaternet | null;
}

interface MaterialsStatePayload {
  materials: MaterialRow[];
  parameters?: ParameterDef[];
  /** The imported earlier stage; null: none. Missing: not sent. */
  earlierStage?: ModelEarlierStage | null;
}

interface GeometryStatePayload {
  coordinates: [number, number][];
  coordinateExpressions: { x?: string; y?: string }[];
  parameters?: ParameterDef[];
}

interface InteriorBoundariesStatePayload {
  coordinates: [number, number][];
  materialBoundaries: MaterialBoundaryRow[];
  selectedMaterialBoundaryId: string | null;
  parameters?: ParameterDef[];
}

interface ResultsPlotStatePayload {
  model: ModelEntry;
  result: AnalysisResult | null;
}

interface ParametersStatePayload {
  parameters: ParameterDef[];
}

interface AnalysisStatePayload {
  coordinates: [number, number][];
  orientation: ModelOrientation;
  analysisLimits: AnalysisLimitsState;
  customSearchPlanes: CustomSearchPlane[];
  customPlanesOnly: boolean;
  blockSearchObjects: BlockSearchObject[];
  options: ModelEntry["options"];
  /** From the main window: the water lines (the Options window sets rapid drawdown on them). */
  piezometricLine?: PiezometricLineState;
  /** From the Options window: the water before drawdown; null: none. Missing: not sent. */
  rapidDrawdown?: PiezometricLineState["rapidDrawdown"] | null;
  /** From a dialog window: a custom search plane to copy into a reference annotation. */
  referenceFromPlaneId?: string;
}

/** Store fields that are also persisted on the active model entry. */
const MODEL_ENTRY_FIELDS = [
  "orientation",
  "coordinates",
  "coordinateExpressions",
  "parameters",
  "materials",
  "materialBoundaries",
  "regionMaterials",
  "piezometricLine",
  "udls",
  "lineLoads",
  "reinforcements",
  "piles",
  "customSearchPlanes",
  "customPlanesOnly",
  "blockSearchObjects",
  "waternet",
  "earlierStage",
  "options",
  "analysisLimits",
  "resultViewSettings",
] as const satisfies readonly (keyof AppState & keyof ModelEntry)[];

/**
 * Apply state received from a dialog window the way store actions do:
 * write it through to the active model entry, and invalidate the analysis
 * result when the analysis inputs actually changed.
 */
/** The water lines with the given water before drawdown (null: none). */
function withRapidDrawdown(
  line: PiezometricLineState,
  rapidDrawdown: PiezometricLineState["rapidDrawdown"] | null,
): PiezometricLineState {
  const { rapidDrawdown: _old, ...rest } = line;
  void _old;
  return rapidDrawdown ? { ...rest, rapidDrawdown } : rest;
}

function applyDialogPatch(patch: Partial<AppState>): void {
  const before = getAnalysisInputSignature(useAppStore.getState());
  // Typed in the dialog window: one undo step per edit of a field there.
  asDialogEdit(() => useAppStore.setState((s) => {
    const modelPatch: Partial<ModelEntry> = {};
    for (const key of MODEL_ENTRY_FIELDS) {
      if (key in patch) {
        (modelPatch as Record<string, unknown>)[key] = patch[key];
      }
    }
    return {
      ...patch,
      models: s.models.map((m) =>
        m.id === s.activeModelId ? { ...m, ...modelPatch } : m,
      ),
    };
  }));
  if (getAnalysisInputSignature(useAppStore.getState()) !== before) {
    useAppStore.getState().invalidateAnalysis();
  }
}

function normalizeMaterialsPayload(
  payload: MaterialsStatePayload | MaterialRow[],
): MaterialsStatePayload {
  if (Array.isArray(payload)) {
    return { materials: payload };
  }
  return payload;
}

function normalizeLoadsPayload(
  payload: LoadsStatePayload | null | undefined,
): LoadsStatePayload | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (!Array.isArray(payload.udls) || !Array.isArray(payload.lineLoads)) {
    return null;
  }
  return payload;
}

function normalizePiezoPayload(
  payload: PiezoStatePayload | null | undefined,
): PiezoStatePayload | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  if (
    !payload.piezometricLine ||
    !Array.isArray(payload.coordinates) ||
    !Array.isArray(payload.materials)
  ) {
    return null;
  }
  return payload;
}

function buildResultsPlotPayloadFromState(): ResultsPlotStatePayload {
  const state = useAppStore.getState();
  const activeModelName =
    state.models.find((m) => m.id === state.activeModelId)?.name ??
    "Active model";

  return {
    model: {
      id: state.activeModelId,
      name: activeModelName,
      orientation: state.orientation,
      coordinates: state.coordinates,
      materials: state.materials,
      materialBoundaries: state.materialBoundaries,
      regionMaterials: state.regionMaterials,
      piezometricLine: state.piezometricLine,
      udls: state.udls,
      lineLoads: state.lineLoads,
      reinforcements: state.reinforcements,
      piles: state.piles,
      customSearchPlanes: state.customSearchPlanes,
      customPlanesOnly: state.customPlanesOnly,
      blockSearchObjects: state.blockSearchObjects,
      // The slices are rebuilt with the model's pore pressure.
      waternet: state.waternet,
      earlierStage: state.earlierStage,
      options: state.options,
      analysisLimits: state.analysisLimits,
    },
    result: state.result,
  };
}

function App() {
  const setRegionMaterials = useAppStore((s) => s.setRegionMaterials);
  const coordinates = useAppStore((s) => s.coordinates);
  const coordinateExpressions = useAppStore((s) => s.coordinateExpressions);
  const materials = useAppStore((s) => s.materials);
  const materialBoundaries = useAppStore((s) => s.materialBoundaries);
  const regionMaterials = useAppStore((s) => s.regionMaterials);
  const selectedRegionKey = useAppStore((s) => s.selectedRegionKey);
  const udls = useAppStore((s) => s.udls);
  const lineLoads = useAppStore((s) => s.lineLoads);
  const reinforcements = useAppStore((s) => s.reinforcements);
  const piles = useAppStore((s) => s.piles);
  const piezometricLine = useAppStore((s) => s.piezometricLine);
  const waternet = useAppStore((s) => s.waternet);
  const earlierStage = useAppStore((s) => s.earlierStage);
  const parameters = useAppStore((s) => s.parameters);
  const orientation = useAppStore((s) => s.orientation);
  const customSearchPlanes = useAppStore((s) => s.customSearchPlanes);
  const customPlanesOnly = useAppStore((s) => s.customPlanesOnly);
  const blockSearchObjects = useAppStore((s) => s.blockSearchObjects);
  const options = useAppStore((s) => s.options);
  const analysisLimits = useAppStore((s) => s.analysisLimits);
  const activeModelId = useAppStore((s) => s.activeModelId);
  const activeModelName = useAppStore((s) => s.models.find((m) => m.id === s.activeModelId)?.name);
  const result = useAppStore((s) => s.result);
  const selectedMaterialBoundaryId = useAppStore(
    (s) => s.selectedMaterialBoundaryId,
  );
  const isMaterialsDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "materials-dialog";
  const isMaterialAssignmentDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "material-assignment-dialog";
  const isGeometryDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "geometry-dialog";
  const isInteriorBoundariesDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "interior-boundaries-dialog";
  const isUdlDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "udl-dialog";
  const isLineLoadsDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "line-loads-dialog";
  const isReinforcementDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "reinforcement-dialog";
  const isPiezoDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "piezo-dialog";
  const isParametersDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "parameters-dialog";
  const isResultsPlotDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "results-plot-dialog";
  const isSearchLimitsDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "search-limits-dialog";
  const isCustomSearchPlanesDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "custom-search-planes-dialog";
  const isOptionsDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "options-dialog";
  const isSensitivityDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "sensitivity-dialog";
  const isReliabilityDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "reliability-dialog";
  const isPlaceDrawingDialogWindow =
    typeof window !== "undefined" &&
    window.location.hash.replace(/^#/, "") === "place-drawing-dialog";
  const suppressNextGeometryBroadcastRef = useRef(false);
  const suppressNextMaterialsBroadcastRef = useRef(false);
  const suppressNextMaterialAssignmentBroadcastRef = useRef(false);
  const suppressNextInteriorBoundariesBroadcastRef = useRef(false);
  const suppressNextLoadsBroadcastRef = useRef(false);
  const suppressNextPiezoBroadcastRef = useRef(false);
  const suppressNextParametersBroadcastRef = useRef(false);
  const suppressNextAnalysisBroadcastRef = useRef(false);
  /** The Results plot window is open: it has asked for its state, and has not closed since. Only then is the result sent to it. */
  const resultsPlotOpenRef = useRef(false);

  const isAnyDialogWindow =
    isMaterialsDialogWindow ||
    isMaterialAssignmentDialogWindow ||
    isGeometryDialogWindow ||
    isInteriorBoundariesDialogWindow ||
    isUdlDialogWindow ||
    isLineLoadsDialogWindow ||
    isReinforcementDialogWindow ||
    isPiezoDialogWindow ||
    isParametersDialogWindow ||
    isResultsPlotDialogWindow ||
    isSearchLimitsDialogWindow ||
    isCustomSearchPlanesDialogWindow ||
    isOptionsDialogWindow ||
    isSensitivityDialogWindow ||
    isReliabilityDialogWindow ||
    isPlaceDrawingDialogWindow;

  // The main window runs the analyses of the Sensitivity and Probabilistic
  // analysis windows and keeps them up to date.
  useSensitivityWindowSync(!isAnyDialogWindow);
  useReliabilityWindowSync(!isAnyDialogWindow);
  // The Place drawing window: the drawings are kept here.
  useDrawingWindowSync(!isAnyDialogWindow);

  useEffect(() => {
    // Escape closes a dialog window, as its Close button does, also from
    // inside a field.  A field or menu that uses Escape itself (an open
    // drop-down list, an edit it cancels) keeps it: it calls
    // preventDefault(), and an open native list never passes the key on.
    if (!isAnyDialogWindow) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      // Leave the field first so a value typed into it is committed and
      // sent to the main window (fields commit on blur), then close.
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) {
        active.blur();
      }
      setTimeout(() => window.close(), 100);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isAnyDialogWindow]);

  useEffect(() => {
    // Dialog windows open at the full dialog height. Fit the window to the
    // content once it has laid out (its state arriving), and afterwards as
    // the window's DialogFit says; the main process keeps it within the
    // opening height. The workspace windows keep their size.
    const keepsHeight = isResultsPlotDialogWindow || isPlaceDrawingDialogWindow;
    if (!isElectron || !isAnyDialogWindow || keepsHeight) return;
    if (typeof ResizeObserver === "undefined") return;
    const mode: DialogFit =
      // Their form changes a lot with the selection: sized on opening only.
      isMaterialsDialogWindow || isReinforcementDialogWindow
        ? "open"
        : // Their results appear below the inputs after a run.
          isSensitivityDialogWindow || isReliabilityDialogWindow
          ? "grow"
          : "follow";
    const start = Date.now();
    let sent = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fit = () => {
      const opening = Date.now() - start < DIALOG_OPENING_MS;
      if (!opening && mode === "open") return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const height = naturalDialogHeight(document, window.innerHeight);
        if (height && shouldFitDialog(mode, opening, height, sent)) {
          sent = height;
          window.cslope.fitDialogHeight(height);
        }
      }, 150);
    };
    const sizes = new ResizeObserver(fit);
    const watchBody = () => {
      sizes.disconnect();
      const body = document.querySelector(DIALOG_BODY_SELECTOR);
      for (const child of Array.from(body?.children ?? [])) sizes.observe(child);
    };
    const tree = new MutationObserver(() => {
      watchBody();
      fit();
    });
    tree.observe(document.body, { childList: true, subtree: true });
    // Once resized, measure again: a rounded pixel can still overflow.
    window.addEventListener("resize", fit);
    watchBody();
    fit();
    return () => {
      clearTimeout(timer);
      sizes.disconnect();
      tree.disconnect();
      window.removeEventListener("resize", fit);
    };
  }, [
    isAnyDialogWindow,
    isMaterialsDialogWindow,
    isReinforcementDialogWindow,
    isResultsPlotDialogWindow,
    isSensitivityDialogWindow,
    isReliabilityDialogWindow,
    isPlaceDrawingDialogWindow,
  ]);

  useEffect(() => {
    // Tell the main process the renderer has mounted so it can
    // close the splash screen and show the main window.
    if (isElectron && !isAnyDialogWindow) {
      window.cslope.appReady();
    }
  }, [isAnyDialogWindow]);

  // The canvas selection, the same in the main window and the dialog windows.
  useSelectionSync(isAnyDialogWindow);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleMaterialsRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendMaterialsState({
        materials: state.materials,
        parameters: state.parameters,
        earlierStage: state.earlierStage ?? null,
      });
    };

    const handleMaterialsChanged = (
      _event: unknown,
      raw: MaterialsStatePayload | MaterialRow[],
    ) => {
      const next = normalizeMaterialsPayload(raw);
      suppressNextMaterialsBroadcastRef.current = true;
      // Materials deleted in the dialog: drop references to them here, as
      // removeMaterial does in this window (the dialog's store does not
      // hold this window's region / piezometric assignments).
      const s = useAppStore.getState();
      const ids = new Set(next.materials.map((m) => m.id));
      const materialAssignment = Object.fromEntries(
        Object.entries(s.piezometricLine.materialAssignment).filter(([id]) =>
          ids.has(id),
        ),
      );
      applyDialogPatch({
        materials: next.materials,
        regionMaterials: s.regionMaterials.filter((a) => ids.has(a.materialId)),
        piezometricLine: { ...s.piezometricLine, materialAssignment },
        ...(s.assigningMaterialId && !ids.has(s.assigningMaterialId)
          ? { assigningMaterialId: null }
          : {}),
        // Removed in the dialog (with the materials' yield stress from it).
        ...(next.earlierStage !== undefined
          ? { earlierStage: next.earlierStage ?? undefined }
          : {}),
      });
      if (
        Array.isArray(next.parameters) &&
        JSON.stringify(next.parameters) !==
          JSON.stringify(useAppStore.getState().parameters)
      ) {
        useAppStore.getState().setParameters(next.parameters);
      }
    };

    const unsubscribeMaterialsRequestState = window.cslope.onMaterialsRequestState(handleMaterialsRequestState);
    const unsubscribeMaterialsChanged = window.cslope.onMaterialsChanged(handleMaterialsChanged);

    return () => {
      unsubscribeMaterialsRequestState();
      unsubscribeMaterialsChanged();
    };
  }, [isAnyDialogWindow]);

  // Keep an open Materials window in sync with the main window (model
  // switch, undo, open file, edits from other dialogs).
  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextMaterialsBroadcastRef.current) {
      suppressNextMaterialsBroadcastRef.current = false;
      return;
    }

    window.cslope.sendMaterialsChanged({
      materials,
      parameters,
      earlierStage: earlierStage ?? null,
    });
  }, [materials, parameters, earlierStage, isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleAssignmentRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendMaterialAssignmentState({
        coordinates: state.coordinates,
        materialBoundaries: state.materialBoundaries,
        regionMaterials: state.regionMaterials,
        materials: state.materials,
        selectedRegionKey: state.selectedRegionKey,
      });
    };

    const handleAssignmentChanged = (
      _event: unknown,
      next: { regionMaterials: RegionMaterials; selectedRegionKey?: string | null },
    ) => {
      suppressNextMaterialAssignmentBroadcastRef.current = true;
      setRegionMaterials(next.regionMaterials);
      // A region picked in the window's list is highlighted on the canvas.
      if (next.selectedRegionKey !== undefined) useAppStore.getState().setSelectedRegionKey(next.selectedRegionKey);
    };

    const unsubscribeMaterialAssignmentRequestState = window.cslope.onMaterialAssignmentRequestState(handleAssignmentRequestState);
    const unsubscribeMaterialAssignmentChanged = window.cslope.onMaterialAssignmentChanged(handleAssignmentChanged);

    return () => {
      unsubscribeMaterialAssignmentRequestState();
      unsubscribeMaterialAssignmentChanged();
    };
  }, [isAnyDialogWindow, setRegionMaterials]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextMaterialAssignmentBroadcastRef.current) {
      suppressNextMaterialAssignmentBroadcastRef.current = false;
      return;
    }

    window.cslope.sendMaterialAssignmentChanged({
      coordinates,
      materialBoundaries,
      regionMaterials,
      materials,
      selectedRegionKey,
    });
  }, [
    coordinates,
    materialBoundaries,
    regionMaterials,
    materials,
    selectedRegionKey,
    isAnyDialogWindow,
  ]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleGeometryRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendGeometryState({
        coordinates: state.coordinates,
        coordinateExpressions: state.coordinateExpressions,
        parameters: state.parameters,
      });
    };

    const handleGeometryChanged = (
      _event: unknown,
      next: GeometryStatePayload,
    ) => {
      suppressNextGeometryBroadcastRef.current = true;
      // Move changed vertices one by one through the store action so that
      // boundary and piezometric points on them follow (the dialog's own
      // store does not hold this window's boundaries).
      const current = useAppStore.getState().coordinates;
      if (current.length === next.coordinates.length) {
        next.coordinates.forEach((c, i) => {
          const prev = useAppStore.getState().coordinates[i];
          if (prev[0] !== c[0] || prev[1] !== c[1]) {
            useAppStore.getState().setCoordinate(i, c);
          }
        });
      }
      applyDialogPatch({
        coordinates: next.coordinates,
        coordinateExpressions: next.coordinateExpressions,
      });
    };

    const unsubscribeGeometryRequestState = window.cslope.onGeometryRequestState(handleGeometryRequestState);
    const unsubscribeGeometryChanged = window.cslope.onGeometryChanged(handleGeometryChanged);

    return () => {
      unsubscribeGeometryRequestState();
      unsubscribeGeometryChanged();
    };
  }, [isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextGeometryBroadcastRef.current) {
      suppressNextGeometryBroadcastRef.current = false;
      return;
    }

    window.cslope.sendGeometryChanged({
      coordinates,
      coordinateExpressions,
      parameters,
    });
  }, [coordinates, coordinateExpressions, parameters, isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleInteriorBoundariesRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendInteriorBoundariesState({
        coordinates: state.coordinates,
        materialBoundaries: state.materialBoundaries,
        selectedMaterialBoundaryId: state.selectedMaterialBoundaryId,
        parameters: state.parameters,
      });
    };

    const handleInteriorBoundariesChanged = (
      _event: unknown,
      next: InteriorBoundariesStatePayload,
    ) => {
      suppressNextInteriorBoundariesBroadcastRef.current = true;
      const patch: {
        coordinates: [number, number][];
        materialBoundaries: MaterialBoundaryRow[];
        selectedMaterialBoundaryId: string | null;
        parameters?: ParameterDef[];
      } = {
        coordinates: next.coordinates,
        materialBoundaries: next.materialBoundaries,
        selectedMaterialBoundaryId: next.selectedMaterialBoundaryId,
      };

      if (Array.isArray(next.parameters)) {
        patch.parameters = next.parameters;
      }

      applyDialogPatch(patch);
    };

    const unsubscribeInteriorBoundariesRequestState = window.cslope.onInteriorBoundariesRequestState(handleInteriorBoundariesRequestState);
    const unsubscribeInteriorBoundariesChanged = window.cslope.onInteriorBoundariesChanged(handleInteriorBoundariesChanged);

    return () => {
      unsubscribeInteriorBoundariesRequestState();
      unsubscribeInteriorBoundariesChanged();
    };
  }, [isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextInteriorBoundariesBroadcastRef.current) {
      suppressNextInteriorBoundariesBroadcastRef.current = false;
      return;
    }

    window.cslope.sendInteriorBoundariesChanged({
      coordinates,
      materialBoundaries,
      selectedMaterialBoundaryId,
      parameters,
    });
  }, [
    coordinates,
    materialBoundaries,
    selectedMaterialBoundaryId,
    parameters,
    isAnyDialogWindow,
  ]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleLoadsRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendLoadsState({
        udls: state.udls,
        lineLoads: state.lineLoads,
        reinforcements: state.reinforcements,
        piles: state.piles,
        parameters: state.parameters,
        coordinates: state.coordinates,
        orientation: state.orientation,
        materialNames: state.materials.map((m) => ({ id: m.id, name: m.name })),
      });
    };

    const handleLoadsChanged = (_event: unknown, next: LoadsStatePayload) => {
      const normalized = normalizeLoadsPayload(next);
      if (!normalized) return;
      suppressNextLoadsBroadcastRef.current = true;
      const patch: {
        udls: UdlRow[];
        lineLoads: LineLoadRow[];
        reinforcements?: ReinforcementRow[];
        piles?: PileRow[];
        parameters?: ParameterDef[];
      } = {
        udls: normalized.udls,
        lineLoads: normalized.lineLoads,
      };
      // Only the reinforcement window sends reinforcement.
      if (Array.isArray(normalized.reinforcements)) {
        patch.reinforcements = normalized.reinforcements;
      }
      if (Array.isArray(normalized.piles)) {
        patch.piles = normalized.piles;
      }

      if (Array.isArray(normalized.parameters)) {
        patch.parameters = normalized.parameters;
      }

      applyDialogPatch(patch);
    };

    const unsubscribeLoadsRequestState = window.cslope.onLoadsRequestState(handleLoadsRequestState);
    const unsubscribeLoadsChanged = window.cslope.onLoadsChanged(handleLoadsChanged);

    return () => {
      unsubscribeLoadsRequestState();
      unsubscribeLoadsChanged();
    };
  }, [isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextLoadsBroadcastRef.current) {
      suppressNextLoadsBroadcastRef.current = false;
      return;
    }

    window.cslope.sendLoadsChanged({
      udls,
      lineLoads,
      reinforcements,
      piles,
      parameters,
      coordinates,
      orientation,
    });
  }, [udls, lineLoads, reinforcements, piles, parameters, coordinates, orientation, isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handlePiezoRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendPiezoState({
        piezometricLine: state.piezometricLine,
        coordinates: state.coordinates,
        materials: state.materials,
        parameters: state.parameters,
        waternet: state.waternet ?? null,
      });
    };

    const handlePiezoChanged = (_event: unknown, next: PiezoStatePayload) => {
      const normalized = normalizePiezoPayload(next);
      if (!normalized) return;
      suppressNextPiezoBroadcastRef.current = true;
      const patch: {
        piezometricLine: PiezometricLineState;
        coordinates: [number, number][];
        materials: MaterialRow[];
        parameters?: ParameterDef[];
        waternet?: ModelWaternet;
      } = {
        piezometricLine: normalized.piezometricLine,
        coordinates: normalized.coordinates,
        materials: normalized.materials,
      };

      if (Array.isArray(normalized.parameters)) {
        patch.parameters = normalized.parameters;
      }
      // Removed in the dialog.
      if (normalized.waternet !== undefined) {
        patch.waternet = normalized.waternet ?? undefined;
      }

      applyDialogPatch(patch);
    };

    const unsubscribePiezoRequestState = window.cslope.onPiezoRequestState(handlePiezoRequestState);
    const unsubscribePiezoChanged = window.cslope.onPiezoChanged(handlePiezoChanged);

    return () => {
      unsubscribePiezoRequestState();
      unsubscribePiezoChanged();
    };
  }, [isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextPiezoBroadcastRef.current) {
      suppressNextPiezoBroadcastRef.current = false;
      return;
    }

    window.cslope.sendPiezoChanged({
      piezometricLine,
      coordinates,
      materials,
      parameters,
      waternet: waternet ?? null,
    });
  }, [piezometricLine, coordinates, materials, parameters, waternet, isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleParametersRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendParametersState({
        parameters: state.parameters,
      });
    };

    const handleParametersChanged = (
      _event: unknown,
      next: ParametersStatePayload,
    ) => {
      suppressNextParametersBroadcastRef.current = true;
      useAppStore.getState().setParameters(next.parameters);
    };

    const unsubscribeParametersRequestState = window.cslope.onParametersRequestState(handleParametersRequestState);
    const unsubscribeParametersChanged = window.cslope.onParametersChanged(handleParametersChanged);

    return () => {
      unsubscribeParametersRequestState();
      unsubscribeParametersChanged();
    };
  }, [isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextParametersBroadcastRef.current) {
      suppressNextParametersBroadcastRef.current = false;
      return;
    }

    window.cslope.sendParametersChanged({ parameters });
  }, [parameters, isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleAnalysisRequestState = () => {
      const state = useAppStore.getState();
      window.cslope.sendAnalysisState({
        coordinates: state.coordinates,
        orientation: state.orientation,
        analysisLimits: state.analysisLimits,
        customSearchPlanes: state.customSearchPlanes,
        customPlanesOnly: state.customPlanesOnly,
        blockSearchObjects: state.blockSearchObjects,
        options: state.options,
        piezometricLine: state.piezometricLine,
      });
    };

    const handleAnalysisChanged = (
      _event: unknown,
      next: AnalysisStatePayload,
    ) => {
      suppressNextAnalysisBroadcastRef.current = true;
      applyDialogPatch({
        coordinates: next.coordinates,
        orientation: next.orientation,
        analysisLimits: next.analysisLimits,
        customSearchPlanes: next.customSearchPlanes,
        customPlanesOnly: next.customPlanesOnly,
        blockSearchObjects: next.blockSearchObjects ?? [],
        options: next.options,
        // Rapid drawdown, set in the Options window, on the water lines.
        ...(next.rapidDrawdown !== undefined
          ? { piezometricLine: withRapidDrawdown(useAppStore.getState().piezometricLine, next.rapidDrawdown) }
          : {}),
      });
      // "Add as reference line" in a dialog window: the plane copied into a
      // reference annotation of the result view.
      if (next.referenceFromPlaneId) {
        useAppStore.getState().addReferenceFromCustomPlane(next.referenceFromPlaneId);
      }
    };

    const unsubscribeAnalysisRequestState = window.cslope.onAnalysisRequestState(handleAnalysisRequestState);
    const unsubscribeAnalysisChanged = window.cslope.onAnalysisChanged(handleAnalysisChanged);

    return () => {
      unsubscribeAnalysisRequestState();
      unsubscribeAnalysisChanged();
    };
  }, [isAnyDialogWindow]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    if (suppressNextAnalysisBroadcastRef.current) {
      suppressNextAnalysisBroadcastRef.current = false;
      return;
    }

    window.cslope.sendAnalysisChanged({
      coordinates,
      orientation,
      analysisLimits,
      customSearchPlanes,
      customPlanesOnly,
      blockSearchObjects,
      options,
      piezometricLine,
    });
  }, [
    coordinates,
    orientation,
    analysisLimits,
    customSearchPlanes,
    customPlanesOnly,
    blockSearchObjects,
    options,
    piezometricLine,
    isAnyDialogWindow,
  ]);

  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;

    const handleResultsPlotRequestState = () => {
      resultsPlotOpenRef.current = true;
      window.cslope.sendResultsPlotState(buildResultsPlotPayloadFromState());
    };

    const unsubscribeResultsPlotRequestState = window.cslope.onResultsPlotRequestState(handleResultsPlotRequestState);
    const unsubscribeResultsPlotClosed = window.cslope.onResultsPlotClosed(() => {
      resultsPlotOpenRef.current = false;
    });
    // The slice hovered in the plot, marked on the result canvas.
    const unsubscribeResultsPlotHover = window.cslope.onResultsPlotHover((_event, outline) => {
      const valid =
        Array.isArray(outline) &&
        outline.length >= 3 &&
        outline.length <= 64 &&
        outline.every((p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v)));
      useAppStore.getState().setHighlightedSlice(valid ? outline : null);
    });

    return () => {
      unsubscribeResultsPlotRequestState();
      unsubscribeResultsPlotClosed();
      unsubscribeResultsPlotHover();
    };
  }, [isAnyDialogWindow]);

  // What buildResultsPlotPayloadFromState sends. The list of models is not
  // in it, only the active one's name: the list changes with every pan of
  // the result sheet and every tick of Run all, and the result is large.
  useEffect(() => {
    if (!isElectron || isAnyDialogWindow) return;
    if (!resultsPlotOpenRef.current) return;
    window.cslope.sendResultsPlotChanged(buildResultsPlotPayloadFromState());
  }, [
    orientation,
    coordinates,
    materials,
    materialBoundaries,
    regionMaterials,
    piezometricLine,
    udls,
    lineLoads,
    reinforcements,
    piles,
    customSearchPlanes,
    customPlanesOnly,
    blockSearchObjects,
    waternet,
    earlierStage,
    options,
    analysisLimits,
    activeModelId,
    activeModelName,
    result,
    isAnyDialogWindow,
  ]);

  if (isMaterialsDialogWindow) {
    return <MaterialsDialogApp />;
  }

  if (isMaterialAssignmentDialogWindow) {
    return <MaterialAssignmentDialogApp />;
  }

  if (isGeometryDialogWindow) {
    return <GeometryDialogApp />;
  }

  if (isInteriorBoundariesDialogWindow) {
    return <InteriorBoundariesDialogApp />;
  }

  if (isUdlDialogWindow) {
    return <UdlDialogApp />;
  }

  if (isLineLoadsDialogWindow) {
    return <LineLoadsDialogApp />;
  }

  if (isReinforcementDialogWindow) {
    return <ReinforcementDialogApp />;
  }

  if (isPiezoDialogWindow) {
    return <PiezoDialogApp />;
  }

  if (isParametersDialogWindow) {
    return <ParametersDialogApp />;
  }

  if (isResultsPlotDialogWindow) {
    return <ResultsPlotDialogApp />;
  }

  if (isSensitivityDialogWindow) {
    return <SensitivityDialogApp />;
  }

  if (isReliabilityDialogWindow) {
    return <ReliabilityDialogApp />;
  }

  if (isPlaceDrawingDialogWindow) {
    return <PlaceDrawingDialogApp />;
  }

  if (isSearchLimitsDialogWindow) {
    return <SearchLimitsDialogApp />;
  }

  if (isCustomSearchPlanesDialogWindow) {
    return <CustomSearchPlanesDialogApp />;
  }

  if (isOptionsDialogWindow) {
    return <OptionsDialogApp />;
  }

  return <AppShell />;
}

export default App;
