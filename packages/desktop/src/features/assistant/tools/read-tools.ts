/** The reading tools: the model and its validation. */
import { lockedObjects } from "./locks";
import type { AppState } from "../../../store/types";
import { defineTool, modelView, validateModel } from "./model-view";
import type { AssistantTool } from "./types";

/** The texts of the project information (Model properties) that have something in them; the sheet's size is not one. */
export function projectInformation(state: AppState): Record<string, string> {
  return Object.fromEntries(
    Object.entries(state.projectInfo).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== ""),
  );
}

/**
 * get_model. With `withProjectInfo` (the user turned on "Send the project
 * information") the answer also carries the project information; without
 * it nothing of it is sent (DECISIONS.md, AI assistant).
 */
function modelTool(withProjectInfo: boolean): AssistantTool {
  return defineTool<Record<string, never>>({
    name: "get_model",
    description:
      "Returns the active model: `definition` is the engine's slope definition in the model's own coordinates (meters, y up; " +
      "exterior boundary `coordinates`, `materials` with their strength `model`, `materialBoundaries`, `regionAssignments`, " +
      "water, loads, reinforcement and piles), `options` the analysis options, `searchLimits` the entry and exit ranges of the " +
      "slip surfaces (used when `enabled`), and `ids` the ids the editing tools take, listed in the same order as the " +
      "definition's lists (so index n of `definition.materialBoundaries` is `ids.interiorBoundaries[n]`). `locked` lists the " +
      "locked objects (kind, id, name): the editing tools leave them alone until the user unlocks them. " +
      (withProjectInfo
        ? "`projectInformation` holds the texts of the sheet's title block that are filled in (title, client, project number and so on); no tool changes them. "
        : "") +
      "Call it before editing, and again when an edit's answer is not enough to go on.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    mutates: false,
    run: (_input, store) => ({
      ok: true,
      data: {
        ...modelView(store.getState()),
        locked: lockedObjects(store.getState()),
        ...(withProjectInfo ? { projectInformation: projectInformation(store.getState()) } : {}),
      },
      changes: [],
    }),
  });
}
export const getModelTool = modelTool(false);
export const getModelWithProjectInfoTool = modelTool(true);

export const validateModelTool = defineTool<Record<string, never>>({
  name: "validate_model",
  description:
    "Checks the active model with the engine's rules and returns its issues: each has a `path` (a JSON pointer into " +
    "get_model's definition, or /options/...), a `code`, a `message` and a `severity`. An error gives a wrong answer or " +
    "none; a warning is often a mistake. An empty list means the model is valid. Every editing tool already returns " +
    "this list after its change.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  mutates: false,
  run: (_input, store) => ({ ok: true, data: { issues: validateModel(store.getState()) }, changes: [] }),
});
