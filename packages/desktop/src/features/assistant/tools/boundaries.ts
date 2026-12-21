/** Interior boundaries and the materials of the regions they make. */
import { isPointInPolygon } from "@cslope/engine";
import type { CoordinateExpression } from "../../../store/types";
import { addedId, count, defineTool, findById, pt, quoted, reject } from "./model-view";
import { lockedRejection } from "./locks";
import { idSchema, pointSchema, pointsSchema } from "./schema";

interface Input {
  action: "add" | "update" | "remove" | "assign_material";
  id?: string;
  points?: [number, number][];
  point?: [number, number];
  materialId?: string;
}

/** The expressions of the points that stay where they were (by index). */
function keptExpressions(before: [number, number][], expressions: CoordinateExpression[] | undefined, after: [number, number][]): CoordinateExpression[] {
  return after.map((p, i) => (before[i] && before[i][0] === p[0] && before[i][1] === p[1] ? (expressions?.[i] ?? {}) : {}));
}

export const editInteriorBoundariesTool = defineTool<Input>({
  name: "edit_interior_boundaries",
  description:
    "Edits the interior boundaries, the lines that split the model into regions (layers, lenses), and which material " +
    'fills each region. "add" creates a boundary through `points` (at least 2; an open line must start and end on the ' +
    "exterior boundary or on another boundary, a closed one repeats its first point at the end) and returns its id; " +
    '"update" replaces the points of boundary `id`; "remove" deletes boundary `id`; "assign_material" gives the region ' +
    "that contains `point` the material `materialId` (it replaces that region's earlier assignment). Regions without an " +
    "assignment get the first material. After a boundary change, check the region assignments in the validation.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "update", "remove", "assign_material"] },
      id: idSchema('For "update" and "remove": the boundary\'s id (get_model ids.interiorBoundaries).'),
      points: pointsSchema('For "add" and "update": the boundary\'s points [[x, y], ...].', 2),
      point: pointSchema('For "assign_material": a point inside the region.'),
      materialId: idSchema('For "assign_material": the material\'s id (get_model ids.materials).'),
    },
    required: ["action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const s = store.getState();
    const number = (id: string) => s.materialBoundaries.findIndex((b) => b.id === id) + 1;
    switch (input.action) {
      case "add": {
        if (!input.points) return reject('"add" needs `points`.', [{ path: "/points", message: "Missing an array." }]);
        s.addMaterialBoundary(input.points.map(([x, y]) => [x, y]));
        const after = store.getState().materialBoundaries;
        const id = addedId(s.materialBoundaries, after)!;
        return { ok: true, data: { id }, changes: [`Added interior boundary ${after.length} with ${count(input.points.length, "point")}.`] };
      }
      case "update":
      case "remove": {
        if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
        const found = findById(s.materialBoundaries, input.id, "interior boundary");
        if ("rejection" in found) return found.rejection;
        const b = found.item;
        const locked = lockedRejection(s, [{ type: "boundary", id: b.id }]);
        if (locked) return locked;
        if (input.action === "remove") {
          s.removeMaterialBoundary(b.id);
          return { ok: true, changes: [`Removed interior boundary ${number(b.id)}.`] };
        }
        if (!input.points) return reject('"update" needs `points`.', [{ path: "/points", message: "Missing an array." }]);
        const points = input.points.map(([x, y]) => [x, y] as [number, number]);
        if (JSON.stringify(points) === JSON.stringify(b.coordinates)) return { ok: true, changes: [] };
        s.updateMaterialBoundary(b.id, { coordinates: points, coordinateExpressions: keptExpressions(b.coordinates, b.coordinateExpressions, points) });
        return { ok: true, changes: [`Changed the points of interior boundary ${number(b.id)} (now ${count(points.length, "point")}).`] };
      }
      case "assign_material": {
        if (!input.point || !input.materialId) {
          return reject('"assign_material" needs `point` and `materialId`.', [
            ...(input.point ? [] : [{ path: "/point", message: "Missing an array." }]),
            ...(input.materialId ? [] : [{ path: "/materialId", message: "Missing a string." }]),
          ]);
        }
        const found = findById(s.materials, input.materialId, "material");
        if ("rejection" in found) return { ...found.rejection, issues: found.rejection.issues?.map((i) => ({ ...i, path: "/materialId" })) };
        const [x, y] = input.point;
        const xs = s.coordinates.map((c) => c[0]);
        const ys = s.coordinates.map((c) => c[1]);
        if (!isPointInPolygon(x, y, xs, ys)) return reject(`The point ${pt(input.point)} is outside the exterior boundary; give a point inside the region.`, [{ path: "/point", message: "Outside the model." }]);
        s.setRegionMaterial([x, y], found.item.id);
        return { ok: true, changes: [`Assigned material ${quoted(found.item.name)} to the region at ${pt(input.point)}.`] };
      }
    }
  },
});
