/**
 * A search spread over evaluators gives exactly the sequential result:
 * every plane (FOS, convergence, crack, interslice data, the order), the
 * critical slices and the number of surfaces evaluated, bit for bit, with
 * the chunks completing in shuffled order (test-pool.ts). The slower
 * searches (non-circular, block, Taylor series) are in
 * parallel-search.test.ts.
 */
import { describe, expect, it } from "vitest";
import type { AnalysisOptions } from "../types/analysis";
import type { CoordinatorEndpoint, FromEvaluator, ToEvaluator } from "./protocol";
import { toCanonicalSlopeDefinition } from "../model/canonical";
import { analyseReliability, analyseReliabilityAsync } from "../model/reliability";
import { verificationOptions } from "../verification/cases";
import { RELIABILITY_CASES } from "../verification/reliability-cases";
import { wasm } from "../facade/internal";
import { h } from "../facade/wire";
import { buildAnalysisSlope, serveEvaluator } from "./evaluator";
import { EvaluatorPool } from "./pool";
import { applyEvaluatedPlane, planeWithoutSlices } from "./protocol";
import { expectSame, fakePool, parallel, problem, sameBits, sequential, SHORT } from "./test-pool";

describe("parallel evaluation gives the sequential result bit for bit", () => {
  const circular: [string, string, Partial<AnalysisOptions>][] = [
    ["V001", "Bishop", { method: "Bishop" }],
    ["V001", "Morgenstern-Price", { method: "Morgenstern-Price" }],
    ["V005", "Bishop, layered", { method: "Bishop" }],
    ["V020", "Morgenstern-Price, layered", { method: "Morgenstern-Price" }],
    ["V036a", "Spencer", { method: "Morgenstern-Price", intersliceFunction: "constant" }],
  ];
  for (const [id, label, options] of circular) {
    it(`circular search: ${id} ${label}`, async () => {
      const def = problem(id);
      const o = { ...verificationOptions(options.method!, options), ...SHORT };
      const seq = sequential(def, o);
      expect(seq.fos).not.toBeNull();
      for (const [n, seed] of [[1, 1], [3, 2]] as const) {
        const par = await parallel(def, o, n, seed);
        expectSame(seq, par);
        expect(par.sent.planes).toBeGreaterThan(0); // the evaluators had a share
      }
    });
  }

  it("reliability: Monte Carlo samples on the critical surface", async () => {
    const c = RELIABILITY_CASES.find((r) => r.id === "V021a")!;
    const def = toCanonicalSlopeDefinition(c.definition);
    const options = { ...verificationOptions("Bishop", c.options), ...SHORT };
    const ro = { method: "monte-carlo" as const, samples: 600, seed: 3 };
    const seqProgress: number[] = [];
    const seq = analyseReliability(def, options, c.variables, { ...ro, onProgress: (p) => seqProgress.push(p) });
    const { pool, sent } = fakePool(3, 13);
    const parProgress: number[] = [];
    const par = await analyseReliabilityAsync(def, options, c.variables, { ...ro, onProgress: (p) => parProgress.push(p) }, pool.reliabilityRunner());
    pool.close();
    expect(sameBits(seq, par)).toBeNull();
    expect(sent.samples).toBeGreaterThan(0);
    // progress rises to the end in both
    expect(seqProgress.at(-1)).toBe(1);
    expect(parProgress.at(-1)).toBe(1);
    for (let i = 1; i < parProgress.length; i++) expect(parProgress[i]).toBeGreaterThanOrEqual(parProgress[i - 1]);
  });

  it("an evaluated plane replaces the fields evaluation set or deleted, in place", () => {
    const target = { lc: [0, 0], rc: [1, 0], cx: 0, cy: 1, radius: 1, fos: null, slices: [], belowMinSize: true } as never;
    const evaluated = { lc: [0, 0], rc: [1, 0], cx: 0, cy: 1, radius: 1, fos: 1.5, slices: null, crack: [0.1, -0.1], converged: true } as never;
    applyEvaluatedPlane(target, evaluated);
    expect(target).toStrictEqual({ lc: [0, 0], rc: [1, 0], cx: 0, cy: 1, radius: 1, fos: 1.5, slices: null, crack: [0.1, -0.1], converged: true });
  });

  it("an evaluator's error fails the analysis, and a closed pool stops", async () => {
    const def = problem("V001");
    const o = { ...verificationOptions("Bishop"), ...SHORT };
    let handler: (m: FromEvaluator) => void = () => {};
    const broken: CoordinatorEndpoint = {
      send: (m) => {
        if (m.type === "surfaces") setTimeout(() => handler({ type: "job-error", job: m.job, error: "boom" }), 0);
      },
      listen: (h) => (handler = h),
    };
    const pool = new EvaluatorPool([broken]);
    await expect(pool.analyse(buildAnalysisSlope(def, o), def, o)).rejects.toThrow("boom");

    const silent: CoordinatorEndpoint = { send: () => {}, listen: () => {} };
    const stuck = new EvaluatorPool([silent], { local: false });
    const run = stuck.analyse(buildAnalysisSlope(def, o), def, o);
    setTimeout(() => stuck.close(), 5);
    await expect(run).rejects.toThrow("closed");
  });
});

describe("a pool that fails", () => {
  const def = problem("V001");
  const o = { ...verificationOptions("Bishop"), ...SHORT };
  type Done = Extract<FromEvaluator, { type: "surfaces-done" }>;
  const resized = (m: Done, by: number): Done => {
    const data = new Float64Array(m.data.length + by);
    data.set(m.data.subarray(0, data.length));
    return { ...m, data };
  };
  const replies: [string, (m: Done) => FromEvaluator, string][] = [
    ["one number short", (m) => resized(m, -1), "incomplete or malformed"],
    ["one number too long", (m) => resized(m, 1), "incomplete or malformed"],
    ["empty", (m) => resized(m, -m.data.length), "incomplete or malformed"],
    ["of another job type", (m) => ({ type: "samples-done", job: m.job, fos: [] }), "unexpected reply"],
    ["an error", (m) => ({ type: "job-error", job: m.job, error: "boom" }), "boom"],
  ];
  /** The engine's place for the next search: another one when a search before it was not freed. */
  const nextPlace = (): number => {
    const handle = wasm().analyse_steps_new(h(buildAnalysisSlope(def, o)));
    wasm().steps_free(handle);
    return handle & 0xfffff;
  };
  for (const [label, change, message] of replies) {
    it(`a reply ${label} fails the analysis, and the pool works again`, async () => {
      const seq = sequential(def, o);
      const { pool } = fakePool(2, 19, {}, (m, i) => (i === 3 && m.type === "surfaces-done" ? change(m) : m));
      const slope = buildAnalysisSlope(def, o);
      const place = nextPlace();
      await expect(pool.analyse(slope, def, o)).rejects.toThrow(message);
      expect(nextPlace()).toBe(place);
      const evaluated = pool.evaluated;
      // the same slope and the same evaluators, the late replies of the failed search among the new ones
      const fos = await pool.analyse(slope, def, o);
      expectSame(seq, { fos, slope, evaluated: pool.evaluated - evaluated });
      pool.close();
    });
  }

  it("a chunk with a surface missing fails in the evaluator", async () => {
    const { pool } = fakePool(1, 23, { local: false });
    const endpoint = (pool as unknown as { endpoints: CoordinatorEndpoint[] }).endpoints[0];
    const send = endpoint.send.bind(endpoint);
    endpoint.send = (m, transfer) => send(m.type === "surfaces" ? { ...m, count: m.count + 1 } : m, transfer);
    await expect(pool.analyse(buildAnalysisSlope(def, o), def, o)).rejects.toThrow("incomplete or malformed");
    pool.close();
  });

  it("closed midway, with the coordinator evaluating too, the analysis stops; later ones do not start", async () => {
    const { pool } = fakePool(2, 29);
    const place = nextPlace();
    const run = pool.analyse(buildAnalysisSlope(def, o), def, o);
    setTimeout(() => pool.close(), 2);
    await expect(run).rejects.toThrow("closed");
    expect(nextPlace()).toBe(place);
    await expect(pool.analyse(buildAnalysisSlope(def, o), def, o)).rejects.toThrow("closed");
  });

  it("two analyses at once on one pool do not mix", async () => {
    const other = problem("V005");
    const { pool } = fakePool(3, 31);
    const [a, b] = [buildAnalysisSlope(def, o), buildAnalysisSlope(other, o)];
    const [fosA, fosB] = await Promise.all([pool.analyse(a, def, o), pool.analyse(b, other, o)]);
    pool.close();
    for (const [seq, slope, fos] of [[sequential(def, o), a, fosA], [sequential(other, o), b, fosB]] as const) {
      expectSame(seq, { slope, fos, evaluated: seq.evaluated });
    }
  });

  it("without evaluators the coordinator does it all", async () => {
    expectSame(sequential(def, o), await parallel(def, o, 0, 37));
  });
});

it("an evaluator takes surfaces as objects too", async () => {
  const def = problem("V001");
  const o = { ...verificationOptions("Bishop"), ...SHORT };
  const seq = sequential(def, o);
  let ask: (m: ToEvaluator) => void = () => {};
  const answers: FromEvaluator[] = [];
  serveEvaluator({ send: (m) => answers.push(m), listen: (h) => (ask = h) });
  ask({ type: "context", key: 1, def, options: o, mpSolver: "iterative" });
  const evaluated = seq.slope.search.slice(0, 5);
  const planes = evaluated.map((p) => ({ ...planeWithoutSlices(p), fos: null }));
  ask({ type: "planes", job: 1, key: 1, planes });
  const [answer] = answers;
  if (answer.type !== "planes-done") throw new Error(answer.type);
  expect(sameBits(answer.planes, evaluated)).toBeNull();
});
