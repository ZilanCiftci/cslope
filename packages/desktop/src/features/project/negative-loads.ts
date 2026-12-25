/** A load that is negative in an imported file, as the message names it: its value, its place and how it acts. */
export type NegativeLoad = string;

/** "1.5", "−20": at most three decimals. */
const show = (v: number) => String(+v.toFixed(3)).replace(/^-/, "−");
const over = (x1: number, x2: number) => `over x = ${show(Math.min(x1, x2))}–${show(Math.max(x1, x2))}`;

/** A distributed load of `q` kPa, or varying from the first to the second value. */
export function negativeDistributedLoad(q: readonly [number, number], x1: number, x2: number): NegativeLoad {
  return `a distributed load of ${show(q[0])}${q[1] !== q[0] ? ` to ${show(q[1])}` : ""} kPa ${over(x1, x2)}, acting downward`;
}

/** A surcharge given as a fill of `unitWeight` kN/m³; `normal`: pressing at right angles to the ground. */
export function negativeSurcharge(unitWeight: number, x1: number, x2: number, normal: boolean): NegativeLoad {
  return `a surcharge of ${show(unitWeight)} kN/m³ ${over(x1, x2)}, acting ${normal ? "into the ground at right angles to it" : "downward"}`;
}

/** A line load; `angle` in degrees from the downward vertical (over 90° it acts upward). */
export function negativeLineLoad(p: number, x: number, angle = 0): NegativeLoad {
  return `a line load of ${show(p)} kN/m at x = ${show(x)}, acting ${angle === 0 ? "downward" : `at ${show(angle)}° from the downward vertical`}`;
}

/**
 * Adds the note on the loads that are negative in the file, if any. The
 * engine takes the size of the value (types/loads.ts), so such a load acts
 * as a positive one: along its direction, not against it.
 */
export function noteNegativeLoads(loads: readonly NegativeLoad[], notes: string[]): void {
  if (loads.length === 0) return;
  const one = loads.length === 1;
  notes.push(`${loads.length} load${one ? " is" : "s are"} negative in the file and read as if positive: ${loads.join("; ")}. Check ${one ? "its" : "their"} direction.`);
}
