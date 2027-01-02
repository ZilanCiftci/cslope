/** Reinforcement elements (anchors, tiebacks, soil nails, geosynthetics) and piles. */
import type { PileRow, PileType, ReinforcementRow, ReinforcementType } from "../../../store/types";
import {
  PILE_DIRECTION_LABELS,
  PILE_LOCATION_LABELS,
  PILE_TYPE_LABELS,
  REINFORCEMENT_TYPE_LABELS,
  pilePreset,
  reinforcementPreset,
} from "../../../utils/reinforcement";
import { addedId, changedFields, defineTool, findById, listText, pt, reject, sentence } from "./model-view";
import { lockedRejection } from "./locks";
import { idSchema, type JsonSchema } from "./schema";

const num = (description: string, minimum?: number): JsonSchema => ({ type: "number", description, ...(minimum !== undefined ? { minimum } : {}) });

const GEOMETRY_PROPERTIES: Record<string, JsonSchema> = {
  x1: num("End 1 x (m): the head at the face (reinforcement) or the top (pile)."),
  y1: num("End 1 y (m)."),
  x2: num("End 2 x (m): the embedded end (reinforcement) or the toe (pile)."),
  y2: num("End 2 y (m)."),
  label: { type: "string", description: "A label shown with the element; empty: none." },
};

// ── Reinforcement ──────────────────────────────────────────────

type ReinforcementFields = Omit<ReinforcementRow, "id">;

const REINFORCEMENT_LABELS: Partial<Record<keyof ReinforcementFields, string>> = {
  type: "type",
  label: "label",
  x1: "x1 (m)",
  y1: "y1 (m)",
  x2: "x2 (m)",
  y2: "y2 (m)",
  tensileCapacity: "tensile capacity T (kN)",
  spacing: "spacing S (m)",
  pullout: "pullout",
  bondStrength: "bond strength (kN/m)",
  bondedLength: "bonded length (m)",
  prestress: "prestress (kN)",
  adhesion: "adhesion (kPa)",
  interfaceFriction: "interface friction (°)",
  scaleFactor: "scale factor α",
  minEmbedment: "minimum embedment (m)",
  developmentLength1: "development length at end 1 (m)",
  developmentLength2: "development length at end 2 (m)",
  end1Capacity: "end 1 capacity (kN)",
  end2Capacity: "end 2 capacity (kN)",
  direction: "direction",
  application: "application",
};

const REINFORCEMENT_PROPERTIES: Record<string, JsonSchema> = {
  type: { type: "string", enum: Object.keys(REINFORCEMENT_TYPE_LABELS), description: "anchor (end-anchored), tieback (grouted), nail (soil nail) or geosynthetic. A new type brings its defaults; the geometry stays." },
  ...GEOMETRY_PROPERTIES,
  tensileCapacity: num("Tensile capacity per element (kN).", 0),
  spacing: num("Out-of-plane spacing (m); 1 for a sheet per meter.", 0),
  pullout: { type: "string", enum: ["none", "bond", "interface", "development"], description: "Pullout along the element: none, constant bond, interface friction, or development lengths." },
  bondStrength: num("Bond strength (kN per m of element), pullout bond.", 0),
  bondedLength: num("Bonded length at end 2 (m), pullout bond; 0: the whole element.", 0),
  prestress: num("Lock-off load (kN per element), finite element analysis.", 0),
  adhesion: num("Interface adhesion (kPa), pullout interface.", 0),
  interfaceFriction: num("Interface friction angle (°), pullout interface.", 0),
  scaleFactor: { type: "number", exclusiveMinimum: 0, maximum: 1, description: "Scale effect correction factor α on the interface friction, pullout interface: 0.8 for a geogrid (default), 0.6 for a geotextile, 1 for none." },
  minEmbedment: num("Minimum length behind the slip surface (m), pullout interface: a shorter element carries nothing on that surface. Default 1; 0: no minimum.", 0),
  developmentLength1: num("Development length from end 1 (m), pullout development.", 0),
  developmentLength2: num("Development length from end 2 (m), pullout development.", 0),
  end1Capacity: num("Plate or facing capacity at end 1 (kN).", 0),
  end2Capacity: num("Anchorage capacity at end 2 (kN).", 0),
  direction: { type: "string", enum: ["axial", "tangent", "bisector"], description: "Direction of the force: along the element, tangent to the slip surface, or the bisector." },
  application: { type: "string", enum: ["active", "passive"], description: "Active (reduces the driving force) or passive (adds to the resistance)." },
};

// ── Piles ──────────────────────────────────────────────────────

type PileFields = Omit<PileRow, "id">;

const PILE_LABELS: Partial<Record<keyof PileFields, string>> = {
  type: "type",
  label: "label",
  x1: "x1 (m)",
  y1: "y1 (m)",
  x2: "x2 (m)",
  y2: "y2 (m)",
  mode: "shear force",
  force: "force (kN)",
  diameter: "diameter (m)",
  spacing: "spacing (m)",
  shearCapacity: "shear capacity (kN)",
  momentCapacity: "bending capacity (kNm)",
  bendingStiffness: "bending stiffness EI (kNm²)",
  angle: "angle θ (°)",
  direction: "force direction",
  application: "application",
  location: "force location",
};

const PILE_PROPERTIES: Record<string, JsonSchema> = {
  type: { type: "string", enum: Object.keys(PILE_TYPE_LABELS), description: "pile (a pile row) or sheet-pile (a sheet pile wall, per meter)." },
  ...GEOMETRY_PROPERTIES,
  mode: { type: "string", enum: ["force", "ito-matsui"], description: "The given shear `force`, or the Ito & Matsui force of the soil between vertical piles." },
  force: num("Shear force per pile (kN), or per meter of wall.", 0),
  diameter: num("Pile diameter or width (m).", 0),
  spacing: num("Center-to-center spacing (m); 1 for a wall.", 0),
  shearCapacity: num("Shear capacity per pile (kN); 0: no limit.", 0),
  momentCapacity: num("Bending capacity per pile (kNm); 0: no limit.", 0),
  bendingStiffness: num("Bending stiffness EI per pile (kNm²), finite element analysis.", 0),
  angle: num("Tilt of the force above horizontal (°), for direction angle."),
  direction: { type: "string", enum: Object.keys(PILE_DIRECTION_LABELS), description: "tangent to the slip surface, perpendicular to the pile, or at `angle`." },
  application: { type: "string", enum: ["active", "passive"], description: "Active or passive." },
  location: { type: "string", enum: Object.keys(PILE_LOCATION_LABELS), description: "Where an Ito & Matsui force acts." },
};

// ── The two tools ──────────────────────────────────────────────

interface Input {
  action: "add" | "update" | "remove";
  id?: string;
  [field: string]: unknown;
}

function patchOf(input: Input): Record<string, unknown> {
  const { action: _a, id: _i, ...patch } = input;
  void _a;
  void _i;
  return patch;
}

export const editReinforcementTool = defineTool<Input>({
  name: "edit_reinforcement",
  description:
    "Adds, changes or removes a reinforcement element: a straight line from end 1 (x1, y1), the head at the face, to end 2 " +
    '(x2, y2), the embedded end. "add" creates one of `type` (default anchor) with the app\'s defaults for that type, then ' +
    'the given fields, and returns its id; "update" changes the given fields of element `id`; "remove" deletes it. ' +
    "Capacities are per element; per meter of slope they are divided by the spacing.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "update", "remove"] },
      id: idSchema('For "update" and "remove": the element\'s id (get_model ids.reinforcements).'),
      ...REINFORCEMENT_PROPERTIES,
    },
    required: ["action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const s = store.getState();
    const patch = patchOf(input) as Partial<ReinforcementFields>;
    const typeName = (t: ReinforcementType) => REINFORCEMENT_TYPE_LABELS[t].toLowerCase();
    if (input.action === "add") {
      s.addReinforcement(patch.type ?? "anchor");
      const id = addedId(s.reinforcements, store.getState().reinforcements)!;
      const { type: _t, ...rest } = patch;
      void _t;
      if (Object.keys(rest).length > 0) store.getState().updateReinforcement(id, rest);
      const row = store.getState().reinforcements.find((r) => r.id === id)!;
      return { ok: true, data: { id }, changes: [sentence(`added reinforcement ${store.getState().reinforcements.length}, ${typeName(row.type)}, from ${pt([row.x1, row.y1])} to ${pt([row.x2, row.y2])}.`)] };
    }
    if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
    const found = findById(s.reinforcements, input.id, "reinforcement element");
    if ("rejection" in found) return found.rejection;
    const before = found.item;
    const number = found.index + 1;
    const locked = lockedRejection(s, [{ type: "reinforcement", id: before.id }]);
    if (locked) return locked;
    if (input.action === "remove") {
      s.removeReinforcement(before.id);
      return { ok: true, changes: [`Removed reinforcement ${number} (${typeName(before.type)}).`] };
    }
    // A new type brings its own defaults; the geometry stays (as in the dialog).
    const next = patch.type && patch.type !== before.type ? { ...reinforcementPreset(patch.type), ...patch } : patch;
    if (Object.keys(next).length === 0) return { ok: true, changes: [] };
    s.updateReinforcement(before.id, next);
    const after = store.getState().reinforcements.find((r) => r.id === before.id)!;
    const parts = changedFields(before, after, REINFORCEMENT_LABELS);
    if (parts.length === 0) return { ok: true, changes: [] };
    return { ok: true, changes: [sentence(`changed reinforcement ${number}: ${listText(parts)}.`)] };
  },
});

export const editPilesTool = defineTool<Input>({
  name: "edit_piles",
  description:
    "Adds, changes or removes a pile row or a sheet pile wall: a line from (x1, y1), the top, to (x2, y2), the toe, that " +
    'resists in shear where a slip surface crosses it. "add" creates one of `type` (default pile) with the app\'s defaults, ' +
    'then the given fields, and returns its id; "update" changes the given fields of pile `id`; "remove" deletes it.',
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "update", "remove"] },
      id: idSchema('For "update" and "remove": the pile\'s id (get_model ids.piles).'),
      ...PILE_PROPERTIES,
    },
    required: ["action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const s = store.getState();
    const patch = patchOf(input) as Partial<PileFields>;
    const typeName = (t: PileType) => PILE_TYPE_LABELS[t].toLowerCase();
    if (input.action === "add") {
      s.addPile(patch.type ?? "pile");
      const id = addedId(s.piles, store.getState().piles)!;
      const { type: _t, ...rest } = patch;
      void _t;
      if (Object.keys(rest).length > 0) store.getState().updatePile(id, rest);
      const row = store.getState().piles.find((p) => p.id === id)!;
      return { ok: true, data: { id }, changes: [sentence(`added ${typeName(row.type)} P${store.getState().piles.length} from ${pt([row.x1, row.y1])} to ${pt([row.x2, row.y2])}.`)] };
    }
    if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
    const found = findById(s.piles, input.id, "pile");
    if ("rejection" in found) return found.rejection;
    const before = found.item;
    const number = found.index + 1;
    const locked = lockedRejection(s, [{ type: "pile", id: before.id }]);
    if (locked) return locked;
    if (input.action === "remove") {
      s.removePile(before.id);
      return { ok: true, changes: [sentence(`removed ${typeName(before.type)} P${number}.`)] };
    }
    // A new type: as in the dialog, a wall takes a given force per meter.
    let next: Partial<PileFields> = patch;
    if (patch.type && patch.type !== before.type) {
      const preset = pilePreset(patch.type);
      next = {
        ...(patch.type === "sheet-pile"
          ? { mode: "force" as const, spacing: 1, application: preset.application, direction: preset.direction }
          : { application: preset.application, direction: preset.direction }),
        ...patch,
      };
    }
    if (Object.keys(next).length === 0) return { ok: true, changes: [] };
    s.updatePile(before.id, next);
    const after = store.getState().piles.find((p) => p.id === before.id)!;
    const parts = changedFields(before, after, PILE_LABELS);
    if (parts.length === 0) return { ok: true, changes: [] };
    return { ok: true, changes: [sentence(`changed ${typeName(before.type)} P${number}: ${listText(parts)}.`)] };
  },
});
