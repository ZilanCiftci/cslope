/**
 * The evaluation's starting models: synthetic sections in models/*.json,
 * each a SlopeDefinition (the engine's format), with optional analysis
 * options and locks, loaded into the app's store as the only model of a new
 * project.
 */
import type { AnalysisOptions, SlopeDefinition } from "@cslope/engine";
import { useAppStore } from "../../src/store/app-store";
import { modelFromDefinition } from "../../src/store/definition-model";
import type { AppState, CanvasObjectRef } from "../../src/store/types";
import { LOCK_KINDS, type LockKind } from "../../src/features/assistant/tools/locks";
import homogeneousSlope from "./models/homogeneous-slope.json";
import slopeLoadBishop from "./models/slope-load-bishop.json";
import slopeLocked from "./models/slope-locked.json";
import slopeWaterTable from "./models/slope-water-table.json";
import twoLayerSlope from "./models/two-layer-slope.json";

export interface ModelFile {
  name: string;
  /** What the model is, for the reader of the task set. */
  description: string;
  definition: SlopeDefinition;
  options?: Partial<AnalysisOptions>;
  /** Objects locked at the start: the unlock tool's kinds, an object by its index in its list. */
  locks?: { kind: LockKind; index?: number }[];
}

export const MODEL_FILES = {
  "homogeneous-slope": homogeneousSlope as ModelFile,
  "two-layer-slope": twoLayerSlope as ModelFile,
  "slope-water-table": slopeWaterTable as ModelFile,
  "slope-locked": slopeLocked as ModelFile,
  "slope-load-bishop": slopeLoadBishop as ModelFile,
} as const;

export type StartModel = keyof typeof MODEL_FILES;

const store = () => useAppStore.getState();

/** The locked object a model file names, with the ids the store gave it. */
function lockRef(state: AppState, lock: { kind: LockKind; index?: number }): CanvasObjectRef {
  const type = LOCK_KINDS[lock.kind];
  if (type === "exterior" || type === "searchLimits") return { type };
  const list: { id: string }[] = {
    boundary: state.materialBoundaries,
    waterLine: state.piezometricLine.lines,
    udl: state.udls,
    lineLoad: state.lineLoads,
    reinforcement: state.reinforcements,
    pile: state.piles,
  }[type];
  const item = list[lock.index ?? 0];
  if (!item) throw new Error(`The model has no ${lock.kind} ${lock.index ?? 0} to lock.`);
  return { type, id: item.id };
}

/** Makes `name` the only model of a new project, with an empty undo history. */
export function loadStartModel(name: StartModel): void {
  const file = MODEL_FILES[name];
  const entry = modelFromDefinition(file.definition, { id: `eval-${name}`, name: file.name, options: file.options });
  store().loadProject({ models: [entry], activeModelId: entry.id });
  for (const lock of file.locks ?? []) store().setObjectLocked(lockRef(store(), lock), true);
  useAppStore.temporal.getState().clear();
}
