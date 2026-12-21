import { describe, expect, it } from "vitest";
import { validateInput, type JsonSchema } from "./schema";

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

  it("throws on a keyword it does not check", () => {
    expect(() => validateInput({ type: "string", pattern: "x" } as unknown as JsonSchema, "x")).toThrow(/pattern/);
  });
});
