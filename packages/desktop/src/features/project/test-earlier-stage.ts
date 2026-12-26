import type { SlopeDefinition } from "@cslope/engine";
import { useAppStore } from "../../store/app-store";
import { modelFromDefinition } from "../../store/definition-model";
import { serializeProject } from "../../store/persistence";

/** For tests: a synthetic project file whose model "Section" has an earlier stage with one valid material and one ("Bad") that is not, unless `valid`. */
export function projectWithEarlierStage(valid = false): string {
  const definition: SlopeDefinition = {
    coordinates: [[0, 0], [0, 15], [15, 15], [35, 5], [50, 5], [50, 0]],
    materials: [{ name: "Clay", model: { kind: "undrained", unitWeight: 18, undrainedShearStrength: 30 } }],
  };
  const bad = { name: "Bad", model: { kind: "undrained" as const, unitWeight: 18, undrainedShearStrength: valid ? 30 : -30 } };
  const model = modelFromDefinition(definition, { id: "m", name: "Section" });
  const earlierStage = { ...definition, materials: [...definition.materials, bad] };
  return JSON.stringify({ ...serializeProject(useAppStore.getState()), activeModelId: "m", models: [{ ...model, earlierStage }] });
}
