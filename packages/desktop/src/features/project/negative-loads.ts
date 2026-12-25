/** A load that is negative in an imported file, as the message names it: by its value and place. */
export interface NegativeLoad {
  text: string;
  inclined?: boolean;
}

/** "1.5", "−20": at most three decimals. */
const show = (v: number) => String(+v.toFixed(3)).replace(/^-/, "−");
const over = (x1: number, x2: number) => `over x = ${show(Math.min(x1, x2))}–${show(Math.max(x1, x2))}`;

/** A distributed load of `q` kPa, or varying from the first to the second value. */
export function negativeDistributedLoad(q: readonly [number, number], x1: number, x2: number): NegativeLoad {
  return { text: `a distributed load of ${show(q[0])}${q[1] !== q[0] ? ` to ${show(q[1])}` : ""} kPa ${over(x1, x2)}` };
}

/** A surcharge given as a fill of `unitWeight` kN/m³. */
export function negativeSurcharge(unitWeight: number, x1: number, x2: number): NegativeLoad {
  return { text: `a surcharge of ${show(unitWeight)} kN/m³ ${over(x1, x2)}` };
}

/** A line load; `angle` in degrees from the downward vertical. */
export function negativeLineLoad(p: number, x: number, angle = 0): NegativeLoad {
  const inclined = angle !== 0;
  return { text: `a line load of ${show(p)} kN/m at x = ${show(x)}${inclined ? ` (${show(angle)}° from the downward vertical)` : ""}`, inclined };
}

/**
 * Adds the note on the loads that are negative in the file, if any. In each
 * of the formats read a positive load acts downward, or along the direction
 * given with it, and a negative one the other way. cSlope has no such load:
 * the engine takes the size of the value (types/loads.ts), so the load acts
 * as a positive one.
 */
export function noteNegativeLoads(loads: readonly NegativeLoad[], notes: string[]): void {
  if (loads.length === 0) return;
  const one = loads.length === 1;
  const along = loads.some((l) => l.inclined) ? " (an inclined one along its angle)" : "";
  notes.push(
    `${loads.length} load${one ? " is" : "s are"} negative in the file and read as acting downward${along}, as if positive: ${loads.map((l) => l.text).join("; ")}. Check ${one ? "its" : "their"} direction.`,
  );
}
