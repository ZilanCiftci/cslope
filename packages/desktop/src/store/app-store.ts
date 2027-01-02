import { create } from "zustand";
import { temporal } from "zundo";
import type { Annotation, AppState, ViewLock } from "./types";
import { isProjectDirty, markProjectClean, withoutPaperViewport } from "./unsaved";
import { marksClearOfTitleBlock, modelViewLock, sameViewLock, viewLockContains } from "../features/view/viewLock";
import { paperContentOf } from "../features/view/extents";
import { benchmarkSheetOf, isBenchmarkSheet, layoutBenchmarkSheet } from "./benchmark-sheet";
import { createAnalysisSlice } from "./slices/analysisSlice";
import { createCanvasToolbarSlice } from "./slices/canvasToolbarSlice";
import { createCanvasSelectionSlice, selectionMirror } from "./slices/canvasSelectionSlice";
import { createBackgroundsSlice } from "./slices/backgroundsSlice";
import { sameSelection, validSelection } from "./canvas-selection";
import { createGeometrySlice } from "./slices/geometrySlice";
import { createLayoutSlice } from "./slices/layoutSlice";
import { createLoadsSlice } from "./slices/loadsSlice";
import {
  createModelsSlice,
  INITIAL_MODEL,
  mapModelToState,
} from "./slices/modelsSlice";
import { createParametersSlice } from "./slices/parametersSlice";
import { createResultViewSlice } from "./slices/resultViewSlice";
import { createViewportSlice } from "./slices/viewportSlice";
import { coalescingHandleSet } from "./undo-coalesce";
export * from "./types";
export * from "./defaults";
export * from "./helpers";
export * from "./selectors";
export { isProjectDirty, markProjectClean, onProjectMarkedClean } from "./unsaved";

/**
 * Fields tracked by undo/redo — geometry, materials, loads, analysis options.
 * Excludes layout, viewport, analysis status, selection state, and model list.
 */
type UndoableState = Pick<
  AppState,
  | "orientation"
  | "coordinates"
  | "coordinateExpressions"
  | "parameters"
  | "materials"
  | "materialBoundaries"
  | "regionMaterials"
  | "piezometricLine"
  | "udls"
  | "lineLoads"
  | "reinforcements"
  | "piles"
  | "customSearchPlanes"
  | "customPlanesOnly"
  | "blockSearchObjects"
  | "waternet"
  | "earlierStage"
  | "analysisLimits"
  | "options"
  | "resultViewSettings"
  | "locks"
  | "backgrounds"
>;

/** The part of the state the undo history keeps. */
export const undoableState = (state: AppState): UndoableState => ({
  orientation: state.orientation,
  coordinates: state.coordinates,
  coordinateExpressions: state.coordinateExpressions,
  parameters: state.parameters,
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
  waternet: state.waternet,
  earlierStage: state.earlierStage,
  analysisLimits: state.analysisLimits,
  options: state.options,
  resultViewSettings: state.resultViewSettings,
  locks: state.locks,
  backgrounds: state.backgrounds,
});

/** The undo history (set once the store exists). */
let undoHistory: () => { pastStates: unknown[]; futureStates: unknown[] } = () => ({ pastStates: [], futureStates: [] });

export const useAppStore = create<AppState>()(
  temporal(
    (...args) => ({
      ...createLayoutSlice(...args),
      ...createModelsSlice(...args),
      ...createGeometrySlice(...args),
      ...createParametersSlice(...args),
      ...createLoadsSlice(...args),
      ...createAnalysisSlice(...args),
      ...createViewportSlice(...args),
      ...createResultViewSlice(...args),
      ...createCanvasToolbarSlice(...args),
      ...createCanvasSelectionSlice(...args),
      ...createBackgroundsSlice(...args),
    }),
    {
      partialize: undoableState,
      limit: 50,
      // Typing in a field is one step, not one per keystroke.
      handleSet: coalescingHandleSet<UndoableState>(() => undoHistory()) as never,
      // Panning and zooming the result paper is no edit: a pan would
      // otherwise push one step per pointer move and evict real edits.
      // The slices replace what they change, so an update that touched none
      // of these fields (the cursor's position, the progress of a run) has
      // the same objects and needs no comparison of their contents.
      equality: (pastState, currentState) =>
        (Object.keys(currentState) as (keyof UndoableState)[]).every((k) => pastState[k] === currentState[k]) ||
        JSON.stringify({ ...pastState, resultViewSettings: withoutPaperViewport(pastState.resultViewSettings) }) ===
        JSON.stringify({ ...currentState, resultViewSettings: withoutPaperViewport(currentState.resultViewSettings) }),
    },
  ),
);

undoHistory = () => useAppStore.temporal.getState();

// Show the starter model the explorer lists (the slices' own defaults are
// a generic model, so the screen and Save showed different data under the
// starter's name).
useAppStore.setState(mapModelToState(INITIAL_MODEL));
useAppStore.temporal.getState().clear();

// The project the app starts with counts as saved.
markProjectClean(useAppStore.getState());

// The canvas selection follows the model: an object deleted (in a window,
// by undo, by another model) is no longer selected, a deleted point no
// longer picked.
let selectionFollowsModel = true;

/** Off in a dialog window, whose store holds only part of the model. */
export function setSelectionFollowsModel(enabled: boolean): void {
  selectionFollowsModel = enabled;
}

useAppStore.subscribe((state) => {
  if (!selectionFollowsModel) return;
  const valid = validSelection(state, state.canvasSelection);
  if (!sameSelection(valid, state.canvasSelection)) {
    useAppStore.setState({
      canvasSelection: valid,
      canvasSelectionCycle: valid ? state.canvasSelectionCycle : null,
      ...selectionMirror(valid, state),
    });
  }
});

/** Set while an undo or redo restores a step: the frame it restores is kept as it was. */
let restoringHistory = false;

/** Runs an undo or redo step; the view lock it restores is not refitted. */
export function restoringHistoryStep(step: () => void): void {
  restoringHistory = true;
  try {
    step();
  } finally {
    restoringHistory = false;
  }
}

// A locked result view that showed the whole model keeps doing so when the
// geometry grows (otherwise the result view and the PDF/PNG exports stayed
// clipped to the old extent). A deliberate zoom to part of the model is
// left alone.
useAppStore.subscribe((state, prev) => {
  if (restoringHistory) return;
  // A result whose circle centre or FOS label (newly shown) falls outside a locked
  // view that shows the whole model, or into the title block at its top:
  // widen the frame to take them in below the block. Only
  // a frame the app fitted itself before the change (with the marks shown
  // then, or without any, as a model starts), not one the user set.
  const marksShown = (s: AppState) => [s.resultViewSettings.showCentreMarker, s.resultViewSettings.showFosLabel].join();
  if (
    state.result &&
    state.activeModelId === prev.activeModelId &&
    (state.result !== prev.result || marksShown(state) !== marksShown(prev))
  ) {
    const lock = state.resultViewSettings.viewLock;
    const content = paperContentOf(state);
    const marks = content.marks ?? [];
    const prevContent = paperContentOf(prev);
    const automatic = (l: ViewLock) =>
      sameViewLock(l, modelViewLock(prevContent, prev.resultViewSettings)) ||
      sameViewLock(l, modelViewLock({ ...prevContent, marks: [] }, prev.resultViewSettings));
    let refit: ViewLock | null = null;
    let refitAnnotations: Annotation[] | null = null;
    if (isBenchmarkSheet(state.resultViewSettings.annotations)) {
      // A benchmark's sheet (Help › Benchmarks) has its own layout: the model
      // low under the title block, the material table clear of what it
      // draws. Laid out again with the result's marks, the table moves
      // (not the F label), and the frame where the table fits nowhere else.
      // Only a layout the app made before the change (with the marks shown
      // then, or without any), not one the user changed.
      const lay = (s: AppState, c: typeof content) =>
        layoutBenchmarkSheet(benchmarkSheetOf(s), c, s.resultViewSettings.annotations, s.resultViewSettings.paperFrame);
      const tableAt = (anns: readonly Annotation[]) => {
        const t = anns.find((a) => a.type === "material-table");
        return t ? `${t.x},${t.y},${t.anchor ?? ""}` : "";
      };
      const now = state.resultViewSettings.annotations;
      const wasLaidOut = [lay(prev, prevContent), lay(prev, { ...prevContent, marks: [] })].some(
        (f) => lock && f.viewLock && sameViewLock(lock, f.viewLock) && tableAt(f.annotations) === tableAt(now),
      );
      if (lock && wasLaidOut) {
        const next = lay(state, content);
        if (next.viewLock && (!sameViewLock(lock, next.viewLock) || tableAt(next.annotations) !== tableAt(now))) {
          refit = next.viewLock;
          refitAnnotations = next.annotations;
        }
      }
    } else if (lock && marks.length > 0 && !marksClearOfTitleBlock(lock, state.resultViewSettings.annotations, marks) && automatic(lock)) {
      refit = modelViewLock(content, state.resultViewSettings);
    }
    if (refit) {
      const history = useAppStore.temporal.getState();
      const tracking = history.isTracking;
      // Running an analysis is not an unsaved change: a clean project
      // stays clean when its frame widens for the result.
      const wasClean = !isProjectDirty(prev);
      history.pause();
      try {
        state.setResultViewSettings(refitAnnotations ? { viewLock: refit, annotations: refitAnnotations } : { viewLock: refit });
      } finally {
        if (tracking) history.resume();
      }
      if (wasClean) markProjectClean(useAppStore.getState());
    }
  }
  if (
    state.coordinates === prev.coordinates ||
    state.activeModelId !== prev.activeModelId ||
    state.coordinates.length < 3
  ) {
    return;
  }
  const lock = state.resultViewSettings.viewLock;
  if (!lock) return;
  if (
    viewLockContains(lock, prev.coordinates) &&
    !viewLockContains(lock, state.coordinates)
  ) {
    // Part of the edit that grew the model, not an undo step of its own
    // (which would also clear the redo stack when a redo grows it again).
    const history = useAppStore.temporal.getState();
    const tracking = history.isTracking;
    history.pause();
    try {
      // The frame the model started with and "Use model bounds" gives.
      state.setResultViewSettings({
        viewLock: modelViewLock(paperContentOf(state), state.resultViewSettings),
      });
    } finally {
      if (tracking) history.resume();
    }
  }
});
