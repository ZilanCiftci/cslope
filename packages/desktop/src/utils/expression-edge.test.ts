import { describe, expect, it } from "vitest";
import {
  evaluate,
  MAX_NESTING,
  resolveCoordinates,
  resolveMaterialModel,
  resolveParameters,
} from "./expression";
import type { MaterialModel } from "@cslope/engine";

const p = (name: string, expression: string, id = name) => ({ id, name, expression });

describe("evaluate: errors", () => {
  it.each([
    ["", "Expression is empty."],
    ["   ", "Expression is empty."],
    [".", "Invalid number literal '.'."],
    ["1e999", "Invalid number literal '1e999'."],
    ["1e308*10", "Result is not a finite number."],
    ["4/(2-2)", "Division by zero."],
    ["2 $ 3", "Unexpected character '$'."],
    ["(1+2", "Expected ')' after expression."],
    ["1 2", "Unexpected token at end of expression."],
    ["*3", "Expected number, variable, or '(' ."],
    ["toString", "Unknown variable: toString."],
  ])("%j → %s", (source, message) => {
    expect(() => evaluate(source, {})).toThrow(message);
  });

  it("an exponent without digits is not part of the number", () => {
    // "2e" is the number 2 followed by the variable e.
    expect(() => evaluate("2e", {})).toThrow("Unexpected token at end of expression.");
    expect(evaluate("2*e", { e: 3 })).toBe(6);
    expect(evaluate("2e+1", {})).toBe(20);
    expect(evaluate(".5+1.", {})).toBe(1.5);
  });

  it("honours precedence, unary signs and whitespace", () => {
    expect(evaluate(" 2 +\t3 * 4\n", {})).toBe(14);
    expect(evaluate("(2+3)*4", {})).toBe(20);
    expect(evaluate("--2", {})).toBe(2);
    expect(evaluate("-(H/2)", { H: 10 })).toBe(-5);
    expect(evaluate("10/4/5", {})).toBe(0.5);
  });
});

describe("resolveParameters", () => {
  it("resolves chains in any order", () => {
    const { resolved, errors } = resolveParameters([
      p("C", "B*2"),
      p("B", "A+1"),
      p("A", "1"),
    ]);
    expect(errors).toEqual({});
    expect(resolved).toEqual({ A: 1, B: 2, C: 4 });
  });

  it("trims names and ignores blank ones", () => {
    const { resolved, errors } = resolveParameters([p("  H ", "5"), p("  ", "3")]);
    expect(resolved).toEqual({ H: 5 });
    expect(errors).toEqual({});
  });

  it("reports cycles and parameters depending on them", () => {
    const { resolved, errors } = resolveParameters([
      p("A", "B+1"),
      p("B", "A+1"),
      p("S", "S"),
      p("D", "A*2"),
    ]);
    expect(resolved).toEqual({});
    expect(errors).toEqual({
      A: "Circular reference detected.",
      B: "Depends on invalid parameter: A.",
      S: "Circular reference detected.",
      D: "Depends on invalid parameter: A.",
    });
  });

  it("reports unknown variables, tokenizer errors and evaluation errors", () => {
    const { resolved, errors } = resolveParameters([
      p("U", "missing*2"),
      p("T", "2 # 3"),
      p("Z", "1/0"),
      p("OK", "3"),
      p("Dep", "Z+OK"),
    ]);
    expect(errors).toEqual({
      U: "Unknown variable: missing.",
      T: "Unexpected character '#'.",
      Z: "Division by zero.",
      Dep: "Depends on invalid parameter: Z.",
    });
    expect(resolved).toEqual({ OK: 3 });
  });

  it("a parameter using a duplicated name is invalid too", () => {
    const { errors } = resolveParameters([
      p("D", "1", "1"),
      p("D", "2", "2"),
      p("E", "D+1"),
    ]);
    expect(errors.D).toBe("Duplicate parameter name.");
    expect(errors.E).toBe("Unknown variable: D.");
  });
});

describe("resolveCoordinates", () => {
  it("evaluates x and y separately and keeps the old value on failure", () => {
    const out = resolveCoordinates(
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
      [{ x: "H", y: "bad" }, { y: " " }],
      { H: 10 },
    );
    expect(out).toEqual([
      [10, 2],
      [3, 4],
      [5, 6],
    ]);
  });

  it("keeps the old x when only x fails", () => {
    expect(resolveCoordinates([[1, 2]], [{ x: "1/0", y: "7" }], {})).toEqual([[1, 7]]);
  });
});

describe("resolveMaterialModel", () => {
  const model = {
    kind: "mohr-coulomb",
    unitWeight: 18,
    cohesion: 5,
    frictionAngle: 30,
  } as MaterialModel;

  it("returns the model itself without expressions", () => {
    expect(resolveMaterialModel(model, undefined, {})).toBe(model);
  });

  it("evaluates numeric fields only and keeps values on failure", () => {
    const out = resolveMaterialModel(
      model,
      {
        cohesion: "c*2",
        frictionAngle: "nope",
        unitWeight: "  ",
        kind: "1",
        cuTop: "5",
        rate: undefined,
      },
      { c: 4 },
    ) as unknown as Record<string, unknown>;
    expect(out).toEqual({
      kind: "mohr-coulomb",
      unitWeight: 18,
      cohesion: 8,
      frictionAngle: 30,
    });
    expect(out).not.toHaveProperty("cuTop");
  });
});

describe("resolveParameters: long chains and deep nesting (#270)", () => {
  it("resolves a chain of 50 000 parameters without running out of stack", () => {
    const n = 50_000;
    const defs = Array.from({ length: n }, (_, i) => p(`p${i}`, i === n - 1 ? "1" : `p${i + 1} + 1`));
    const { resolved, errors } = resolveParameters(defs);
    expect(errors).toEqual({});
    expect(resolved.p0).toBe(n);
    expect(resolved[`p${n - 1}`]).toBe(1);
  });

  it("reports a circle at the end of a long chain on every parameter of it", () => {
    const n = 20_000;
    const defs = Array.from({ length: n }, (_, i) => p(`p${i}`, `p${(i + 1) % n} + 1`));
    const { resolved, errors } = resolveParameters(defs);
    expect(resolved).toEqual({});
    expect(errors.p0).toBe("Circular reference detected.");
    expect(errors[`p${n - 1}`]).toBe("Depends on invalid parameter: p0.");
    expect(errors.p1).toBe("Depends on invalid parameter: p2.");
  });

  it("takes any number of signs, and refuses parentheses nested past the limit", () => {
    expect(evaluate(`${"-".repeat(20_001)}2`, {})).toBe(-2);
    expect(evaluate(`${"-+".repeat(10_000)}2`, {})).toBe(2);
    expect(Object.is(evaluate("-0", {}), -0)).toBe(true);
    expect(Object.is(evaluate("--0", {}), 0)).toBe(true);
    const nested = (depth: number) => `${"(".repeat(depth)}1${")".repeat(depth)}`;
    expect(evaluate(nested(MAX_NESTING), {})).toBe(1);
    expect(() => evaluate(nested(MAX_NESTING + 1), {})).toThrow(`Parentheses are nested more than ${MAX_NESTING} deep.`);
    expect(() => evaluate(nested(20_000), {})).toThrow(/nested more than/);
    // side by side is not nesting
    expect(evaluate(Array.from({ length: 500 }, () => "(1)").join("+"), {})).toBe(500);
    expect(resolveParameters([p("a", nested(20_000))]).errors.a).toMatch(/nested more than/);
  });

  // The resolution as it was written before #270 (a function calling itself):
  // the same values, the same messages and the same order for any small set.
  const before = (defs: { name: string; expression: string }[]) => {
    const resolved: Record<string, number> = {};
    const errors: Record<string, string> = {};
    const byName = new Map(defs.map((d) => [d.name, d]));
    const deps = new Map(defs.map((d) => [d.name, new Set(d.expression.match(/[a-z]\w*/g) ?? [])]));
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (name: string): void => {
      if (done.has(name) || errors[name]) return;
      if (visiting.has(name)) {
        errors[name] = "Circular reference detected.";
        return;
      }
      visiting.add(name);
      for (const dep of deps.get(name) ?? []) {
        if (!byName.has(dep)) {
          errors[name] = `Unknown variable: ${dep}.`;
          continue;
        }
        visit(dep);
        if (errors[dep] && !errors[name]) errors[name] = `Depends on invalid parameter: ${dep}.`;
      }
      visiting.delete(name);
      if (!errors[name]) {
        try {
          resolved[name] = evaluate(byName.get(name)!.expression, resolved);
        } catch (err) {
          errors[name] = (err as Error).message;
        }
      }
      done.add(name);
    };
    for (const name of byName.keys()) visit(name);
    return { resolved, errors };
  };

  it("gives what the resolution gave before, for random sets with circles, unknown names and errors", () => {
    let seed = 12345;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 400; round++) {
      const count = 1 + random(7);
      const names = Array.from({ length: count }, (_, i) => `v${i}`);
      const defs = names.map((name) => {
        const terms = Array.from({ length: random(4) }, () => {
          const pick = random(10);
          return pick < 7 ? names[random(count)] : pick < 8 ? "missing" : pick < 9 ? "1/0" : "2";
        });
        return p(name, terms.length ? terms.join(" + ") : String(random(9)));
      });
      const now = resolveParameters(defs);
      const was = before(defs);
      expect(now, JSON.stringify(defs)).toEqual(was);
      expect(Object.keys(now.resolved)).toEqual(Object.keys(was.resolved));
      expect(Object.keys(now.errors)).toEqual(Object.keys(was.errors));
    }
  });
});
