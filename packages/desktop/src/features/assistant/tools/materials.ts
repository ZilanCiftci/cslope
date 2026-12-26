/** Adding, changing and removing materials. */
import { MATERIAL_MODEL_LABELS, type MaterialModel, type MaterialModelKind } from "@cslope/engine";
import { createDefaultModel, switchModelKind } from "../../properties/sections/material-forms/model-defaults";
import type { MaterialRow } from "../../../store/types";
import {
  checkedName,
  activeModelEntry,
  addedId,
  changedFields,
  defineTool,
  findById,
  listText,
  newErrorsAt,
  quoted,
  reject,
  sentence,
  validateEntry,
} from "./model-view";
import { idSchema, type JsonSchema } from "./schema";

const KINDS = Object.keys(MATERIAL_MODEL_LABELS) as MaterialModelKind[];

type ModelPatch = { kind?: MaterialModelKind } & Record<string, unknown>;

interface Input {
  action: "add" | "update" | "remove";
  id?: string;
  name?: string;
  model?: ModelPatch;
}

const modelSchema: JsonSchema = {
  type: "object",
  description:
    "The strength model, as in definition.materials[n].model: `kind` and the fields of that kind. Common kinds: " +
    '"mohr-coulomb" {unitWeight (kN/m³), cohesion (kPa), frictionAngle (°)}, "undrained" {unitWeight, ' +
    'undrainedShearStrength (kPa)}, "impenetrable" {unitWeight} (bedrock), "high-strength" {unitWeight}; all kinds take ' +
    "unitWeightSat (kN/m³, below the water). Only the fields given change; null removes an optional field. A new `kind` " +
    "starts from that kind's defaults (keeping γ, γsat and the fields every kind has), then the given fields apply. The " +
    "engine checks the result; a model it rejects changes nothing.",
  properties: { kind: { type: "string", enum: KINDS } },
  additionalProperties: true,
};

/** The material's model with a patch applied. */
function patchedModel(current: MaterialModel, patch: ModelPatch): MaterialModel {
  const { kind, ...fields } = patch;
  const next = (kind && kind !== current.kind ? switchModelKind(current, kind) : { ...current }) as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as unknown as MaterialModel;
}

function describeModel(model: MaterialModel): string {
  return MATERIAL_MODEL_LABELS[model.kind] ?? model.kind;
}

/** A model field in words: "unitWeightSat" is "unit weight sat"; the common ones by their names in the app. */
function fieldWords(key: string): string {
  const named: Record<string, string> = { unitWeightSat: "saturated unit weight", ru: "ru", bBar: "B̄" };
  return named[key] ?? key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

/**
 * "unit weight from 18 to 19, ..." for the fields of a model that changed;
 * a field whose expression the new value replaces says so.
 */
function modelChanges(before: MaterialModel, after: MaterialModel, expressions: Partial<Record<string, string>> = {}): string[] {
  if (before.kind !== after.kind) {
    const dropped = Object.values(expressions).some((e) => !!e);
    return [`model from ${describeModel(before)} to ${describeModel(after)}${dropped ? " (replacing its expressions)" : ""}`];
  }
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => k !== "kind");
  return keys.flatMap((key) =>
    changedFields(before, after, { [key]: fieldWords(key) }).map((part) => {
      const expression = expressions[key];
      return expression ? `${part} (replacing the expression ${quoted(expression)})` : part;
    }),
  );
}

/** The model fields whose value differs between two models of one kind. */
function changedModelKeys(before: MaterialModel, after: MaterialModel): Set<string> {
  const a = before as unknown as Record<string, unknown>;
  const b = after as unknown as Record<string, unknown>;
  return new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])));
}

export const editMaterialTool = defineTool<Input>({
  name: "edit_material",
  description:
    'Adds, changes or removes a material. "add" creates one (Mohr-Coulomb with the app\'s defaults, then `name` and ' +
    '`model` apply) and returns its id; "update" changes the material `id` (its `name`, fields of its `model`); "remove" ' +
    "deletes the material `id` with its region assignments (a model keeps at least one material). Materials take effect " +
    "in a region through edit_interior_boundaries' assign_material; the first material fills regions without an assignment.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "update", "remove"] },
      id: idSchema('For "update" and "remove": the material\'s id (get_model ids.materials).'),
      name: { type: "string", minLength: 1, description: "The material's name, as the user sees it." },
      model: modelSchema,
    },
    required: ["action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (given, store) => {
    const named = checkedName(given.name);
    if ("rejection" in named) return named.rejection;
    const input: Input = { ...given, ...named };
    const s = store.getState();
    if (input.action === "add") {
      const draft: MaterialRow = { id: "new", name: input.name ?? "New material", color: "", model: createDefaultModel("mohr-coulomb", 20) };
      draft.model = input.model ? patchedModel(draft.model, input.model) : draft.model;
      const entry = activeModelEntry(s);
      const index = s.materials.length;
      const errors = newErrorsAt(validateEntry(entry), validateEntry({ ...entry, materials: [...s.materials, draft] }), [`/materials/${index}`]);
      if (errors.length > 0) return reject("The engine rejects this material; nothing was changed.", errors.map((e) => ({ path: e.path.replace(`/materials/${index}`, ""), message: e.message })));
      s.addMaterial();
      const id = addedId(s.materials, store.getState().materials)!;
      const added = store.getState().materials.find((m) => m.id === id)!;
      store.getState().updateMaterial(id, { ...(input.name !== undefined ? { name: input.name } : {}), model: patchedModel(added.model, input.model ?? {}) });
      const row = store.getState().materials.find((m) => m.id === id)!;
      return { ok: true, data: { id }, changes: [`Added material ${quoted(row.name)} (${describeModel(row.model)}).`] };
    }
    if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
    const found = findById(s.materials, input.id, "material");
    if ("rejection" in found) return found.rejection;
    const { item, index } = found;
    if (input.action === "remove") {
      if (s.materials.length <= 1) return reject("A model keeps at least one material; change this one instead of removing it.");
      s.removeMaterial(item.id);
      return { ok: true, changes: [`Removed material ${quoted(item.name)}.`] };
    }
    const model = input.model ? patchedModel(item.model, input.model) : item.model;
    const name = input.name ?? item.name;
    if (model !== item.model) {
      const entry = activeModelEntry(s);
      const materials = s.materials.map((m) => (m.id === item.id ? { ...m, model } : m));
      const errors = newErrorsAt(validateEntry(entry), validateEntry({ ...entry, materials }), [`/materials/${index}`]);
      if (errors.length > 0) return reject("The engine rejects this material model; nothing was changed.", errors.map((e) => ({ path: e.path.replace(`/materials/${index}`, ""), message: e.message })));
    }
    const parts = [...(name !== item.name ? [`name from ${quoted(item.name)} to ${quoted(name)}`] : []), ...modelChanges(item.model, model, item.modelExpressions)];
    if (parts.length === 0) return { ok: true, changes: [] };
    // A typed value replaces the field's expression, as in the materials
    // dialog; a field given with the value it has keeps its expression.
    const changedKeys = changedModelKeys(item.model, model);
    const newKind = model.kind !== item.model.kind;
    const modelExpressions = item.modelExpressions
      ? Object.fromEntries(Object.entries(item.modelExpressions).filter(([k]) => !changedKeys.has(k) && !newKind))
      : undefined;
    s.updateMaterial(item.id, { name, model, ...(modelExpressions ? { modelExpressions } : {}) });
    return { ok: true, changes: [sentence(`changed material ${quoted(item.name)}: ${listText(parts)}.`)] };
  },
});
