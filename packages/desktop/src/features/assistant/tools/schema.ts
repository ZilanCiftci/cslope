/**
 * The JSON schemas of the assistant's tool inputs, and their check.
 *
 * A tool's input schema is what a language model sees, so it stays in a
 * small subset of JSON Schema that every provider accepts: objects with
 * properties, required and additionalProperties, arrays with items and a
 * length, strings with enum, numbers and integers with a range, booleans,
 * and a type list for null. `validateInput` checks exactly this subset; an
 * unknown keyword in a schema is a programming error, not ignored.
 */

export type JsonType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";

export interface JsonSchema {
  type: JsonType | JsonType[];
  description?: string;
  /** object */
  properties?: Record<string, JsonSchema>;
  required?: string[];
  /** object: false rejects unknown keys; true (or absent on an object without properties) allows any. */
  additionalProperties?: boolean;
  /** array */
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  /** string */
  enum?: (string | number | boolean | null)[];
  minLength?: number;
  /** number, integer */
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
}

const KEYWORDS = new Set([
  "type",
  "description",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "enum",
  "minLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
]);

/** The longest string any tool input may hold (a name, a text), whatever its schema says. */
export const MAX_TEXT = 2000;
/** The most items any array of a tool input may hold, whatever its schema says. */
export const MAX_ITEMS = 5000;

/** One problem with a tool's input: where (a JSON pointer) and what. */
export interface InputIssue {
  path: string;
  message: string;
}

function typeOf(value: unknown): JsonType | "undefined" | "other" {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "boolean":
      return "boolean";
    case "number":
      return Number.isInteger(value) ? "integer" : "number";
    case "object":
      return "object";
    case "undefined":
      return "undefined";
    default:
      return "other";
  }
}

function matchesType(value: unknown, type: JsonType): boolean {
  const actual = typeOf(value);
  if (type === "number") return (actual === "number" || actual === "integer") && Number.isFinite(value);
  return actual === type;
}

function describeType(type: JsonType | JsonType[]): string {
  const list = Array.isArray(type) ? type : [type];
  const names = list.map((t) => (t === "integer" ? "a whole number" : t === "null" ? "null" : t === "array" ? "an array" : t === "object" ? "an object" : `a ${t}`));
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

function describeValue(value: unknown): string {
  const t = typeOf(value);
  if (t === "string") return `the string ${JSON.stringify(value)}`;
  if (t === "number" || t === "integer") return Number.isFinite(value) ? String(value) : "a number that is not finite";
  if (t === "array") return "an array";
  if (t === "object") return "an object";
  return String(value);
}

/** A string or an array over the size every tool input is held to. */
function sizeIssue(value: unknown, at: string): InputIssue | null {
  if (typeof value === "string" && value.length > MAX_TEXT) return { path: at, message: `Must have at most ${MAX_TEXT} characters, got ${value.length}.` };
  if (Array.isArray(value) && value.length > MAX_ITEMS) return { path: at, message: `Must have at most ${MAX_ITEMS} items, got ${value.length}.` };
  return null;
}

/** The size limits in a part of the input that no schema describes (a free object, an array without `items`). */
function sizeIssues(value: unknown, path: string): InputIssue[] {
  const own = sizeIssue(value, path || "/");
  if (own) return [own];
  if (Array.isArray(value)) return value.flatMap((item, i) => sizeIssues(item, `${path}/${i}`));
  if (value !== null && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => sizeIssues(item, `${path}/${key}`));
  return [];
}

/**
 * The problems of `value` against `schema`; empty when it is valid. Paths
 * are JSON pointers from the input's root ("" for the root itself).
 */
export function validateInput(schema: JsonSchema, value: unknown, path = ""): InputIssue[] {
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error(`Unsupported schema keyword "${key}" at ${path || "/"}`);
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const type = types.find((t) => matchesType(value, t));
  const at = path || "/";
  // The size limits come first, whatever the schema says: the other messages quote the value,
  // and an array's items would each get an issue.
  const tooLarge = sizeIssue(value, at);
  if (tooLarge) return [tooLarge];
  if (!type) {
    return [{ path: at, message: value === undefined ? `Missing ${describeType(schema.type)}.` : `Expected ${describeType(schema.type)}, got ${describeValue(value)}.` }];
  }
  if (schema.enum && !schema.enum.includes(value as never)) {
    return [{ path: at, message: `Expected one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}, got ${describeValue(value)}.` }];
  }
  const issues: InputIssue[] = [];
  if (type === "number" || type === "integer") {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) issues.push({ path: at, message: `Must be at least ${schema.minimum}, got ${n}.` });
    if (schema.exclusiveMinimum !== undefined && n <= schema.exclusiveMinimum) issues.push({ path: at, message: `Must be greater than ${schema.exclusiveMinimum}, got ${n}.` });
    if (schema.maximum !== undefined && n > schema.maximum) issues.push({ path: at, message: `Must be at most ${schema.maximum}, got ${n}.` });
  } else if (type === "string") {
    const s = value as string;
    if (schema.minLength !== undefined && s.length < schema.minLength) issues.push({ path: at, message: `Must have at least ${schema.minLength} character${schema.minLength === 1 ? "" : "s"}.` });
  } else if (type === "array") {
    const a = value as unknown[];
    if (schema.minItems !== undefined && a.length < schema.minItems) issues.push({ path: at, message: `Must have at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}, got ${a.length}.` });
    if (schema.maxItems !== undefined && a.length > schema.maxItems) issues.push({ path: at, message: `Must have at most ${schema.maxItems} item${schema.maxItems === 1 ? "" : "s"}, got ${a.length}.` });
    if (schema.items) a.forEach((item, i) => issues.push(...validateInput(schema.items!, item, `${path}/${i}`)));
    else a.forEach((item, i) => issues.push(...sizeIssues(item, `${path}/${i}`)));
  } else if (type === "object") {
    const o = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (o[key] === undefined) issues.push({ path: `${path}/${key}`, message: `Missing ${describeType(properties[key]?.type ?? "object")}.` });
    }
    for (const [key, item] of Object.entries(o)) {
      const sub = properties[key];
      if (sub) {
        if (item !== undefined) issues.push(...validateInput(sub, item, `${path}/${key}`));
      } else if (schema.additionalProperties === false) {
        const known = Object.keys(properties);
        issues.push({ path: `${path}/${key}`, message: `Unknown key "${key}". Known keys: ${known.join(", ")}.` });
      } else issues.push(...sizeIssues(item, `${path}/${key}`));
    }
  }
  return issues;
}

// ── Schema building blocks shared by the tools ─────────────────

export const pointSchema = (description = "A point [x, y] in meters, in the model's coordinates."): JsonSchema => ({
  type: "array",
  description,
  items: { type: "number" },
  minItems: 2,
  maxItems: 2,
});

export const pointsSchema = (description: string, minItems: number): JsonSchema => ({
  type: "array",
  description,
  items: pointSchema(),
  minItems,
});

export const idSchema = (description: string): JsonSchema => ({ type: "string", description, minLength: 1 });
