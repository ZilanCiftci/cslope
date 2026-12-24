import { describe, expect, it } from "vitest";
import { MAX_ITEMS, MAX_TEXT, validateInput, type JsonSchema } from "./schema";

const schema: JsonSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["add", "remove"] },
    count: { type: "integer", minimum: 1, maximum: 3 },
    ratio: { type: "number", exclusiveMinimum: 0 },
    name: { type: "string", minLength: 1 },
    points: { type: "array", items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 }, minItems: 1 },
    factors: { type: ["object", "null"], properties: { a: { type: "number" } }, required: ["a"], additionalProperties: false },
    free: { type: "object", additionalProperties: true },
  },
  required: ["action"],
  additionalProperties: false,
};

describe("validateInput", () => {
  it("accepts a valid input", () => {
    expect(validateInput(schema, { action: "add", count: 2, ratio: 0.5, name: "x", points: [[0, 1]], factors: null, free: { any: 1 } })).toEqual([]);
    expect(validateInput(schema, { action: "remove", factors: { a: 1 } })).toEqual([]);
  });

  it("reports each problem with its path", () => {
    const issues = validateInput(schema, {
      count: 1.5,
      ratio: 0,
      name: "",
      points: [[0], [1, "2"]],
      factors: { b: 1 },
      other: true,
    });
    expect(issues.map((i) => i.path)).toEqual(["/action", "/count", "/ratio", "/name", "/points/0", "/points/1/1", "/factors/a", "/factors/b", "/other"]);
  });

  it("checks enums and ranges", () => {
    expect(validateInput(schema, { action: "move" })[0].message).toBe('Expected one of "add", "remove", got the string "move".');
    expect(validateInput(schema, { action: "add", count: 4 })[0].message).toBe("Must be at most 3, got 4.");
  });

  it("rejects a value that is not an object at the root", () => {
    expect(validateInput(schema, [1])).toEqual([{ path: "/", message: "Expected an object, got an array." }]);
  });

  describe("the size limits of every input, whatever its schema says", () => {
    it("refuses a string over the limit, without quoting it", () => {
      expect(MAX_TEXT).toBe(2000);
      expect(validateInput(schema, { action: "add", name: "x".repeat(MAX_TEXT) })).toEqual([]);
      expect(validateInput(schema, { action: "add", name: "x".repeat(MAX_TEXT + 1) })).toEqual([
        { path: "/name", message: "Must have at most 2000 characters, got 2001." },
      ]);
      // Also where the schema expects something else: the usual message would quote the whole text.
      expect(validateInput(schema, { action: "y".repeat(3000) })).toEqual([{ path: "/action", message: "Must have at most 2000 characters, got 3000." }]);
      expect(validateInput(schema, { action: "add", count: "9".repeat(2001) })).toEqual([
        { path: "/count", message: "Must have at most 2000 characters, got 2001." },
      ]);
    });

    it("refuses an array over the limit with one issue, not one for each item", () => {
      expect(MAX_ITEMS).toBe(5000);
      const point = [0, 1];
      expect(validateInput(schema, { action: "add", points: Array.from({ length: MAX_ITEMS }, () => point) })).toEqual([]);
      // (every item is wrong too)
      expect(validateInput(schema, { action: "add", points: Array.from({ length: MAX_ITEMS + 1 }, () => "no point") })).toEqual([
        { path: "/points", message: "Must have at most 5000 items, got 5001." },
      ]);
      expect(validateInput({ type: "array", items: { type: "number" }, maxItems: 10_000 }, Array.from({ length: 6000 }, () => 1))).toEqual([
        { path: "/", message: "Must have at most 5000 items, got 6000." },
      ]);
    });

    it("holds the parts no schema describes to them too", () => {
      expect(validateInput(schema, { action: "add", free: { note: "z".repeat(2001), list: [new Array(5001).fill(0)] } })).toEqual([
        { path: "/free/note", message: "Must have at most 2000 characters, got 2001." },
        { path: "/free/list/0", message: "Must have at most 5000 items, got 5001." },
      ]);
    });
  });

  it("throws on a keyword it does not check", () => {
    expect(() => validateInput({ type: "string", pattern: "x" } as unknown as JsonSchema, "x")).toThrow(/pattern/);
  });
});
