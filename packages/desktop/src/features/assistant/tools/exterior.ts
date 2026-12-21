/** Editing the exterior boundary (the outline of the model). */
import type { AppState } from "../../../store/types";
import { draggedByExteriorMove, lockedRejection } from "./locks";
import { count, defineTool, pt, reject } from "./model-view";
import { pointSchema, pointsSchema } from "./schema";

interface Input {
  action: "set" | "move" | "insert" | "remove";
  points?: [number, number][];
  index?: number;
  point?: [number, number];
}

/** A typed value replaces the point's expression, as typing a number in its cell does. */
function clearExpressionsOfChangedPoints(state: () => AppState, before: [number, number][]): void {
  const s = state();
  s.coordinates.forEach((c, i) => {
    const e = s.coordinateExpressions[i];
    if (e?.x && before[i]?.[0] !== c[0]) state().setCoordinateExpression(i, "x", undefined);
    if (e?.y && before[i]?.[1] !== c[1]) state().setCoordinateExpression(i, "y", undefined);
  });
}

export const editExteriorTool = defineTool<Input>({
  name: "edit_exterior_boundary",
  description:
    "Edits the exterior boundary, the closed outline of the model (definition.coordinates; meters, y up). " +
    'action "set" replaces the whole outline with `points` (at least 3, in order around the outline); ' +
    '"move" moves the point at `index` (0-based, as in definition.coordinates) to `point`, and interior boundary and ' +
    'piezometric line points on that vertex move with it; "insert" puts `point` before `index` (index = the number of ' +
    'points appends it); "remove" deletes the point at `index` (the outline keeps at least 3). Interior boundaries ' +
    "must still reach the outline afterwards; the answer's validation says if they do not.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["set", "move", "insert", "remove"] },
      points: pointsSchema('For "set": the outline\'s points [[x, y], ...].', 3),
      index: { type: "integer", minimum: 0, description: 'For "move", "insert" and "remove": the 0-based point index.' },
      point: pointSchema('For "move" and "insert": the point [x, y].'),
    },
    required: ["action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const s = store.getState();
    const n = s.coordinates.length;
    const before = s.coordinates;
    const locked = lockedRejection(s, [{ type: "exterior" }]);
    if (locked) return locked;
    switch (input.action) {
      case "set": {
        if (!input.points) return reject('"set" needs `points`.', [{ path: "/points", message: "Missing an array." }]);
        s.setCoordinates(input.points.map(([x, y]) => [x, y]));
        clearExpressionsOfChangedPoints(store.getState, before);
        return { ok: true, changes: [`Replaced the exterior boundary with ${count(input.points.length, "point")}.`] };
      }
      case "move":
      case "insert":
      case "remove": {
        const { index } = input;
        if (index === undefined) return reject(`"${input.action}" needs \`index\`.`, [{ path: "/index", message: "Missing a whole number." }]);
        const max = input.action === "insert" ? n : n - 1;
        if (index > max) return reject(`The exterior boundary has ${count(n, "point")}; index ${index} is out of range.`, [{ path: "/index", message: `Must be at most ${max}.` }]);
        if (input.action === "remove") {
          if (n <= 3) return reject("The exterior boundary keeps at least 3 points; move a point instead of removing it.");
          s.removeCoordinate(index);
          return { ok: true, changes: [`Removed point ${index + 1} ${pt(before[index])} of the exterior boundary.`] };
        }
        if (!input.point) return reject(`"${input.action}" needs \`point\`.`, [{ path: "/point", message: "Missing an array." }]);
        const point: [number, number] = [input.point[0], input.point[1]];
        if (input.action === "insert") {
          s.insertCoordinateAt(index, point);
          return { ok: true, changes: [`Added a point ${pt(point)} to the exterior boundary as point ${index + 1}.`] };
        }
        const old = before[index];
        if (old[0] === point[0] && old[1] === point[1]) return { ok: true, changes: [] };
        // Points of locked boundaries and lines on this vertex would move along.
        const dragged = lockedRejection(s, draggedByExteriorMove(s, index), "move");
        if (dragged) return dragged;
        s.setCoordinate(index, point);
        clearExpressionsOfChangedPoints(store.getState, before);
        return { ok: true, changes: [`Moved point ${index + 1} of the exterior boundary from ${pt(old)} to ${pt(point)}.`] };
      }
    }
  },
});
