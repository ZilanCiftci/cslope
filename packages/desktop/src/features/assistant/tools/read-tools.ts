/** The reading tools: the model and its validation. */
import { lockedObjects } from "./locks";
import { defineTool, modelView, validateModel } from "./model-view";

export const getModelTool = defineTool<Record<string, never>>({
  name: "get_model",
  description:
    "Returns the active model: `definition` is the engine's slope definition in the model's own coordinates (meters, y up; " +
    "exterior boundary `coordinates`, `materials` with their strength `model`, `materialBoundaries`, `regionAssignments`, " +
    "water, loads, reinforcement and piles), `options` the analysis options, `searchLimits` the entry and exit ranges of the " +
    "slip surfaces (used when `enabled`), and `ids` the ids the editing tools take, listed in the same order as the " +
    "definition's lists (so index n of `definition.materialBoundaries` is `ids.interiorBoundaries[n]`). `locked` lists the " +
    "locked objects (kind, id, name): the editing tools leave them alone until the user unlocks them. Call it before " +
    "editing, and again when an edit's answer is not enough to go on.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  mutates: false,
  run: (_input, store) => ({ ok: true, data: { ...modelView(store.getState()), locked: lockedObjects(store.getState()) }, changes: [] }),
});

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
