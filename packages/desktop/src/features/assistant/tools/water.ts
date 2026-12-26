/** Water: the piezometric lines and which material uses which line. */
import type { CoordinateExpression } from "../../../store/types";
import { addedId, checkedName, count, defineTool, findById, listText, quoted, reject, sentence } from "./model-view";
import { lockedRejection } from "./locks";
import { idSchema, pointsSchema } from "./schema";

interface Input {
  action: "add" | "update" | "remove" | "assign_material" | "set_free_water";
  id?: string;
  points?: [number, number][];
  name?: string;
  main?: boolean;
  materialId?: string;
  enabled?: boolean;
}

function keptExpressions(before: [number, number][], expressions: CoordinateExpression[] | undefined, after: [number, number][]): CoordinateExpression[] {
  return after.map((p, i) => (before[i] && before[i][0] === p[0] && before[i][1] === p[1] ? (expressions?.[i] ?? {}) : {}));
}

export const editWaterTool = defineTool<Input>({
  name: "edit_piezometric_lines",
  description:
    "Edits the water: piezometric lines give the pore pressure below them (u = γw × the head). " +
    '"add" creates a line through `points` (at least 2, from left to right across the model) with an optional `name`, and ' +
    'returns its id; "update" changes line `id`: its `points`, its `name`, or `main: true` to make it the main line (the ' +
    'free water and the materials without a line of their own use it); "remove" deletes line `id`; "assign_material" ' +
    'makes material `materialId` use line `id` (only matters with two or more lines); "set_free_water" with `enabled` ' +
    "says whether water above the ground stands on it as free water (on) or the line is cut at the ground (off).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "update", "remove", "assign_material", "set_free_water"] },
      id: idSchema('For "update", "remove" and "assign_material": the line\'s id (get_model ids.piezometricLines).'),
      points: pointsSchema('For "add" and "update": the line\'s points [[x, y], ...].', 2),
      name: { type: "string", minLength: 1, description: 'For "add" and "update": the line\'s name.' },
      main: { type: "boolean", enum: [true], description: 'For "update": true makes this the main line.' },
      materialId: idSchema('For "assign_material": the material\'s id (get_model ids.materials).'),
      enabled: { type: "boolean", description: 'For "set_free_water": free water on or off.' },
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
    const lines = s.piezometricLine.lines;
    if (input.action === "add") {
      if (!input.points) return reject('"add" needs `points`.', [{ path: "/points", message: "Missing an array." }]);
      s.addPiezoLine(input.points.map(([x, y]) => [x, y]));
      const id = addedId(lines, store.getState().piezometricLine.lines)!;
      if (input.name !== undefined) store.getState().renamePiezoLine(id, input.name);
      const line = store.getState().piezometricLine.lines.find((l) => l.id === id)!;
      return { ok: true, data: { id }, changes: [`Added piezometric line ${quoted(line.name)} with ${count(line.coordinates.length, "point")}.`] };
    }
    if (input.action === "set_free_water") {
      if (input.enabled === undefined) return reject('"set_free_water" needs `enabled`.', [{ path: "/enabled", message: "Missing a boolean." }]);
      const now = s.piezometricLine.freeWater !== false;
      if (now === input.enabled) return { ok: true, changes: [] };
      s.setPiezoFreeWater(input.enabled);
      return { ok: true, changes: [input.enabled ? "Turned on free water above the ground." : "Turned off free water above the ground: the piezometric lines are cut at the ground."] };
    }
    if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
    const found = findById(lines, input.id, "piezometric line");
    if ("rejection" in found) return found.rejection;
    const line = found.item;
    if (input.action === "remove" || input.action === "update") {
      const locked = lockedRejection(s, [{ type: "waterLine", id: line.id }]);
      if (locked) return locked;
    }
    if (input.action === "remove") {
      s.removePiezoLine(line.id);
      return { ok: true, changes: [`Removed piezometric line ${quoted(line.name)}.`] };
    }
    if (input.action === "assign_material") {
      if (!input.materialId) return reject('"assign_material" needs `materialId`.', [{ path: "/materialId", message: "Missing a string." }]);
      const mat = findById(s.materials, input.materialId, "material");
      if ("rejection" in mat) return { ...mat.rejection, issues: mat.rejection.issues?.map((i) => ({ ...i, path: "/materialId" })) };
      if (s.piezometricLine.materialAssignment[mat.item.id] === line.id) return { ok: true, changes: [] };
      s.setPiezoMaterialAssignment(mat.item.id, line.id);
      return { ok: true, changes: [`Material ${quoted(mat.item.name)} now uses piezometric line ${quoted(line.name)}.`] };
    }
    // update
    const parts: string[] = [];
    if (input.points) {
      const points = input.points.map(([x, y]) => [x, y] as [number, number]);
      if (JSON.stringify(points) !== JSON.stringify(line.coordinates)) {
        s.setPiezometricLine({
          lines: store.getState().piezometricLine.lines.map((l) =>
            l.id === line.id ? { ...l, coordinates: points, coordinateExpressions: keptExpressions(l.coordinates, l.coordinateExpressions, points) } : l,
          ),
        });
        parts.push(`set its points (now ${count(points.length, "point")})`);
      }
    }
    if (input.main) {
      const pl = store.getState().piezometricLine;
      const currentMain = pl.mainLineId && pl.lines.some((l) => l.id === pl.mainLineId) ? pl.mainLineId : pl.lines[0]?.id;
      if (currentMain !== line.id) {
        store.getState().setPiezoMainLine(line.id);
        parts.push("made it the main line");
      }
    }
    if (input.name !== undefined && input.name !== line.name) {
      store.getState().renamePiezoLine(line.id, input.name);
      parts.push(`renamed it ${quoted(input.name)}`);
    }
    if (parts.length === 0) return { ok: true, changes: [] };
    return { ok: true, changes: [sentence(`changed piezometric line ${quoted(line.name)}: ${listText(parts)}.`)] };
  },
});
