/** Distributed loads and line loads. */
import type { AppState, LineLoadRow, UdlRow } from "../../../store/types";
import { addedId, changedFields, defineTool, findById, listText, num, quoted, reject, sentence } from "./model-view";
import { lockedRejection } from "./locks";
import { idSchema } from "./schema";

interface Input {
  kind: "distributed" | "line";
  action: "add" | "update" | "remove";
  id?: string;
  magnitude?: number;
  x1?: number;
  x2?: number;
  direction?: "vertical" | "normal";
  x?: number;
  angle?: number;
  y?: number | null;
}

const UDL_LABELS = { magnitude: "q (kPa)", x1: "x1 (m)", x2: "x2 (m)", direction: "direction" } as const;
const LINE_LABELS = { magnitude: "P (kN/m)", x: "x (m)", angle: "angle (°)", y: "y (m)" } as const;
const UDL_FIELDS = Object.keys(UDL_LABELS) as (keyof typeof UDL_LABELS)[];
const LINE_FIELDS = Object.keys(LINE_LABELS) as (keyof typeof LINE_LABELS)[];

/** The given fields of one kind of load; the names of fields of the other kind given by mistake. */
function fieldsOf<K extends string>(input: Input, fields: readonly K[]): { patch: Partial<Record<K, unknown>>; given: string[] } {
  const record = input as unknown as Record<string, unknown>;
  const patch: Partial<Record<K, unknown>> = {};
  for (const f of fields) if (record[f] !== undefined) patch[f] = record[f];
  return { patch, given: Object.keys(patch) };
}

function wrongFields(input: Input): string[] {
  const other = input.kind === "distributed" ? LINE_FIELDS.filter((f) => !(UDL_FIELDS as string[]).includes(f)) : UDL_FIELDS.filter((f) => !(LINE_FIELDS as string[]).includes(f));
  const record = input as unknown as Record<string, unknown>;
  return other.filter((f) => record[f] !== undefined);
}

/** The expressions of the fields whose value did not change (a typed value replaces an expression). */
function keptExpressions<E extends object>(expressions: E | undefined, changed: string[]): E | undefined {
  if (!expressions) return undefined;
  return Object.fromEntries(Object.entries(expressions).filter(([k]) => !changed.includes(k))) as E;
}

/** "q (kPa) from 10 to 12 (replacing the expression "q0")" for each field that changed. */
function changedParts<T extends { expressions?: object }>(before: T, after: T, labels: Partial<Record<keyof T, string>>): string[] {
  const expressions = (before.expressions ?? {}) as Record<string, string | undefined>;
  return (Object.keys(labels) as (keyof T)[]).flatMap((key) =>
    changedFields(before, after, { [key]: labels[key] } as Partial<Record<keyof T, string>>).map((part) => {
      const expression = expressions[key as string];
      return expression ? `${part} (replacing the expression ${quoted(expression)})` : part;
    }),
  );
}

/**
 * A negative load is refused, as the Python package refuses it: the engine
 * takes the size of the value, so "−20" would act as 20.
 * `given`: the value, or none when the last load's would be copied.
 */
function negativeRejection(what: "line load" | "distributed load", given: number | undefined) {
  const wrong =
    given !== undefined
      ? `The magnitude of a ${what} cannot be negative, got ${num(given)}`
      : `Give the magnitude of the new ${what}: without one it takes that of the last load, which is negative`;
  return reject(
    `${wrong}. Give a magnitude of 0 or more; to take away load, lower the magnitude of an existing load or remove it. ` +
      (what === "line load"
        ? "A line load acts along its angle, which this tool sets from -90 to 90°; for one that pulls upward, tell the user to enter an angle over 90° under Model › Loads & support › Line loads."
        : "A distributed load acts downward or into the ground at right angles to it; if the user wants an uplift pressure, say that it cannot be modeled as a distributed load."),
    [{ path: "/magnitude", message: "Must be 0 or more." }],
  );
}

export const editLoadsTool = defineTool<Input>({
  name: "edit_loads",
  description:
    'Adds, changes or removes a load. `kind` "distributed": a distributed load of `magnitude` q (kPa) on the ground from ' +
    "`x1` to `x2` (m), `direction` \"vertical\" (default) or \"normal\" to the ground; `kind` \"line\": a line load of " +
    "`magnitude` P (kN per meter of slope) at `x` (m), inclined `angle` (°) from the downward vertical, positive towards +x, " +
    "and with a non-zero angle optionally at elevation `y` (m; null: the ground at x). \"add\" creates a load (the app's " +
    'defaults, then the given fields) and returns its id; "update" changes the given fields of load `id`; "remove" deletes it.',
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["distributed", "line"] },
      action: { type: "string", enum: ["add", "update", "remove"] },
      id: idSchema('For "update" and "remove": the load\'s id (get_model ids.distributedLoads or ids.lineLoads).'),
      magnitude: { type: "number", description: "q (kPa) or P (kN/m), 0 or more." },
      x1: { type: "number", description: "Distributed: start x (m)." },
      x2: { type: "number", description: "Distributed: end x (m)." },
      direction: { type: "string", enum: ["vertical", "normal"], description: "Distributed: vertical, or normal to the ground." },
      x: { type: "number", description: "Line: x (m)." },
      angle: { type: "number", minimum: -90, maximum: 90, description: "Line: inclination from the downward vertical (°)." },
      y: { type: ["number", "null"], description: "Line: elevation of the load point (m), with a non-zero angle; null: the ground." },
    },
    required: ["kind", "action"],
    additionalProperties: false,
  },
  mutates: true,
  run: (input, store) => {
    const wrong = wrongFields(input);
    if (wrong.length > 0) {
      return reject(`A ${input.kind} load has no ${listText(wrong)}.`, wrong.map((f) => ({ path: `/${f}`, message: `Not a field of a ${input.kind} load.` })));
    }
    const s = store.getState();
    const distributed = input.kind === "distributed";
    const what = distributed ? "distributed load" : "line load";
    const list: readonly { id: string }[] = distributed ? s.udls : s.lineLoads;
    if (input.action !== "remove") {
      // (a new load takes the value of the last one when none is given)
      const copied = input.action === "add" && input.magnitude === undefined ? (list.at(-1) as UdlRow | LineLoadRow | undefined)?.magnitude : undefined;
      if ((input.magnitude ?? copied ?? 0) < 0) return negativeRejection(what, input.magnitude);
    }
    const { patch } = distributed ? fieldsOf(input, UDL_FIELDS) : fieldsOf(input, LINE_FIELDS);
    if (input.action === "add") {
      if (distributed) s.addUdl();
      else s.addLineLoad();
      const after = distributed ? store.getState().udls : store.getState().lineLoads;
      const id = addedId(list, after)!;
      apply(store.getState, distributed, id, patch);
      const row = (distributed ? store.getState().udls : store.getState().lineLoads).find((l) => l.id === id)!;
      const text = distributed
        ? `Added a distributed load of ${num(row.magnitude)} kPa from x ${num((row as UdlRow).x1)} to ${num((row as UdlRow).x2)} m.`
        : `Added a line load of ${num(row.magnitude)} kN/m at x ${num((row as LineLoadRow).x)} m.`;
      return { ok: true, data: { id }, changes: [text] };
    }
    if (!input.id) return reject(`"${input.action}" needs \`id\`.`, [{ path: "/id", message: "Missing a string." }]);
    const found = findById(list, input.id, what);
    if ("rejection" in found) return found.rejection;
    const number = found.index + 1;
    const locked = lockedRejection(s, [{ type: distributed ? "udl" : "lineLoad", id: found.item.id }]);
    if (locked) return locked;
    if (input.action === "remove") {
      if (distributed) s.removeUdl(found.item.id);
      else s.removeLineLoad(found.item.id);
      return { ok: true, changes: [`Removed ${what} ${number}.`] };
    }
    const before = found.item as UdlRow | LineLoadRow;
    apply(store.getState, distributed, before.id, patch);
    const after = (distributed ? store.getState().udls : store.getState().lineLoads).find((l) => l.id === before.id)!;
    const parts = distributed
      ? changedParts(before as UdlRow, after as UdlRow, UDL_LABELS)
      : changedParts(before as LineLoadRow, after as LineLoadRow, LINE_LABELS);
    if (parts.length === 0) return { ok: true, changes: [] };
    return { ok: true, changes: [sentence(`changed ${what} ${number}: ${listText(parts)}.`)] };
  },
});

/**
 * Sets the given fields whose value differs from the load's (y null: no
 * elevation). Nothing differs: the load is left as it is, its expressions
 * too, and no undo step is made.
 */
function apply(get: () => AppState, distributed: boolean, id: string, patch: Record<string, unknown>): void {
  const s = get();
  const rows: readonly (UdlRow | LineLoadRow)[] = distributed ? s.udls : s.lineLoads;
  const row = rows.find((l) => l.id === id);
  if (!row) return;
  const current = row as unknown as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const wanted = value === null ? undefined : value;
    if (JSON.stringify(wanted) !== JSON.stringify(current[key])) next[key] = wanted;
  }
  const changed = Object.keys(next);
  if (changed.length === 0) return;
  if (row.expressions) next.expressions = keptExpressions(row.expressions, changed);
  if (distributed) s.updateUdl(id, next);
  else s.updateLineLoad(id, next);
}
