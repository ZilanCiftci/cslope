import { describe, expect, it } from "vitest";
import { analyseSlope, buildSlope, DEFAULT_ANALYSIS_OPTIONS, toCanonicalSlopeDefinition, type MaterialModel, type SlopeDefinition } from "@cslope/engine";
import { readZip, writeZip, writeZipDeflated } from "../../../utils/zip";
import { parseGszXml, parseSlipSurfaceCsv, readGsz } from "./gsz-read";
import { gszToDefinition } from "./gsz-to-definition";
import { modelToGsz, modelToGszXml } from "./gsz-write";
import { gszImports } from "../importGsz";
import { modelFromDefinition } from "../../../store/definition-model";

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(data);
      c.close();
    },
  });
  const out = source.pipeThrough(new CompressionStream("deflate-raw") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** A ZIP with one deflated entry, as the format's files are written. */
async function deflatedZip(name: string, text: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(text);
  const comp = await deflateRaw(data);
  const stored = writeZip([{ name, data }]);
  // rewrite the stored entry as method 8 with the compressed bytes
  const nameBytes = new TextEncoder().encode(name);
  const local = new Uint8Array(30 + nameBytes.length);
  local.set(stored.subarray(0, 30 + nameBytes.length));
  const lv = new DataView(local.buffer);
  lv.setUint16(8, 8, true);
  lv.setUint32(18, comp.length, true);
  const cenStart = 30 + nameBytes.length + data.length;
  const cen = stored.slice(cenStart, cenStart + 46 + nameBytes.length);
  const cv = new DataView(cen.buffer);
  cv.setUint16(10, 8, true);
  cv.setUint32(20, comp.length, true);
  const end = stored.slice(stored.length - 22);
  const ev = new DataView(end.buffer);
  ev.setUint32(16, local.length + comp.length, true);
  const out = new Uint8Array(local.length + comp.length + cen.length + end.length);
  out.set(local, 0);
  out.set(comp, local.length);
  out.set(cen, local.length + comp.length);
  out.set(end, local.length + comp.length + cen.length);
  return out;
}

// Two layers under a 1:2 slope from y = 10 (x ≤ 10) down to y = 5 (x ≥ 20);
// the layer boundary at y = 3 has a corner (point 9) on the right edge only
// of the lower region (a T-junction for the upper one).
const XML = `<?xml version="1.0" encoding="UTF-8"?>
<GSIData Version="11.11">
  <Analyses Len="2">
    <Analysis><ID>1</ID><Name>Short term</Name><Kind>Slope stability</Kind><Method>Spencer</Method><GeometryId>1</GeometryId></Analysis>
    <Analysis><ID>2</ID><Name>Seepage</Name><Kind>Seepage</Kind><GeometryId>1</GeometryId></Analysis>
  </Analyses>
  <Contexts Len="1">
    <Context>
      <AnalysisID>1</AnalysisID>
      <GeometryUsesMaterials Len="2">
        <GeometryUsesMaterial ID="Regions-1" Entry="1" />
        <GeometryUsesMaterial ID="Regions-2" Entry="2" />
      </GeometryUsesMaterials>
    </Context>
  </Contexts>
  <Coordinates><EngCoords UnitSystem="Metric" /></Coordinates>
  <Geometries Len="1">
    <Geometry>
      <Points Len="9">
        <Point ID="1" X="0" Y="10" /><Point ID="2" X="10" Y="10" /><Point ID="3" X="20" Y="5" />
        <Point ID="4" X="30" Y="5" /><Point ID="5" X="30" Y="3" /><Point ID="6" X="0" Y="3" />
        <Point ID="7" X="0" Y="0" /><Point ID="8" X="30" Y="0" /><Point ID="9" X="15" Y="3" />
      </Points>
      <Regions Len="2">
        <Region><ID>1</ID><PointIDs>1,2,3,4,5,6</PointIDs></Region>
        <Region><ID>2</ID><PointIDs>6,9,5,8,7</PointIDs></Region>
      </Regions>
    </Geometry>
  </Geometries>
  <Materials Len="2">
    <Material><ID>1</ID><Name>Fill</Name><Color>RGB=(255,128,0)</Color><SlopeModel>MohrCoulomb</SlopeModel>
      <StressStrain><UnitWeight>19</UnitWeight><CohesionPrime>2</CohesionPrime><PhiPrime>32</PhiPrime><Rf Missing="true" /></StressStrain></Material>
    <Material><ID>2</ID><Name>Clay</Name><SlopeModel>UndrainedPhiZero</SlopeModel>
      <StressStrain><UnitWeight>17</UnitWeight><Cohesion>25</Cohesion></StressStrain></Material>
  </Materials>
  <StabilityItems Len="1">
    <StabilityItem>
      <AnalysisID>1</AnalysisID>
      <Entry>
        <DataPoints Len="5">
          <DataPoint Number="1" X="0" Y="6" /><DataPoint Number="2" X="30" Y="4" />
          <DataPoint Number="3" X="2" Y="11.5" /><DataPoint Number="4" X="8" Y="11.5" /><DataPoint Number="5" X="5" Y="10" />
        </DataPoints>
        <PiezometricSurfaces Len="1">
          <PiezometricSurface><ID>1</ID><DataPoints Len="2"><DataPoint>1</DataPoint><DataPoint>2</DataPoint></DataPoints></PiezometricSurface>
        </PiezometricSurfaces>
        <MaterialUsesPiezs Len="1"><MaterialUsesPiez ID="1" UsesID="1" /></MaterialUsesPiezs>
        <Surcharges Len="1">
          <Surcharge><ID>1</ID><Pressure>20</Pressure><DataPoints Len="2"><DataPoint>3</DataPoint><DataPoint>4</DataPoint></DataPoints></Surcharge>
        </Surcharges>
        <LineLoadPoints Len="1">
          <LineLoadPoint><ID>5</ID><LineLoad><Value>40</Value><Direction Plunge="90" Trend="0" /></LineLoad></LineLoadPoint>
        </LineLoadPoints>
        <SlipSurface>
          <DirectionOfSlip>LeftToRight</DirectionOfSlip>
          <Option>EntryExit</Option>
          <EntryExit>
            <LeftSideLeftPt X="1" Y="10" /><LeftSideRightPt X="9" Y="10" />
            <RightSideLeftPt X="21" Y="5" /><RightSideRightPt X="29" Y="5" />
          </EntryExit>
          <NumberOfSlicesPerSlip>40</NumberOfSlicesPerSlip>
        </SlipSurface>
      </Entry>
    </StabilityItem>
  </StabilityItems>
  <WaterItems Len="1">
    <WaterItem><AnalysisID>1</AnalysisID><Entry><UnitWaterWeight>9.807</UnitWaterWeight><ResultInputInfo><Option>PiezoSurface</Option></ResultInputInfo></Entry></WaterItem>
  </WaterItems>
</GSIData>`;

const CSV = "SlipNum,SlipFOS,SlipCenterX,SlipCenterY,SlipRadiusX,SlipWeight,SlipOrigSearchMethod,MobilizedShearDirection\n1,1.5,15,18,14,900,5,-1.5707963\n2,999,15,18,1,0,5,-1.57\n3,1.4,14,17,13.5,800,5,-1.5707963\n";

/**
 * A slope of one material from y = 10 down to y = 5, facing right (sliding
 * left to right) or its mirror image about x = 15 (sliding right to left).
 * `material` is the material's <SlopeModel> and fields, `functions` the
 * file's <Functions>.
 */
const slopeXml = (rtl: boolean, material: string, functions = "") => {
  const X = (x: number) => (rtl ? 30 - x : x);
  const pts = [[0, 10], [10, 10], [20, 5], [30, 5], [30, 0], [0, 0]];
  return `<?xml version="1.0" encoding="UTF-8"?>
<GSIData Version="11.11">
  <Analyses Len="1"><Analysis><ID>1</ID><Name>Slope</Name><Kind>Slope stability</Kind><Method>Spencer</Method><GeometryId>1</GeometryId></Analysis></Analyses>
  <Contexts Len="1"><Context><AnalysisID>1</AnalysisID><GeometryUsesMaterials Len="1"><GeometryUsesMaterial ID="Regions-1" Entry="1" /></GeometryUsesMaterials></Context></Contexts>
  <Coordinates><EngCoords UnitSystem="Metric" /></Coordinates>
  ${functions}
  <Geometries Len="1"><Geometry>
    <Points Len="6">${pts.map(([x, y], i) => `<Point ID="${i + 1}" X="${X(x)}" Y="${y}" />`).join("")}</Points>
    <Regions Len="1"><Region><ID>1</ID><PointIDs>1,2,3,4,5,6</PointIDs></Region></Regions>
  </Geometry></Geometries>
  <Materials Len="1"><Material><ID>1</ID><Name>Clay</Name>${material}</Material></Materials>
  <StabilityItems Len="1"><StabilityItem><AnalysisID>1</AnalysisID><Entry><SlipSurface>
    <DirectionOfSlip>${rtl ? "RightToLeft" : "LeftToRight"}</DirectionOfSlip>
    <Option>EntryExit</Option>
    <EntryExit><LeftSideLeftPt X="1" Y="10" /><LeftSideRightPt X="9" Y="10" /><RightSideLeftPt X="21" Y="5" /><RightSideRightPt X="29" Y="5" /></EntryExit>
  </SlipSurface></Entry></StabilityItem></StabilityItems>
</GSIData>`;
};
/** The format's anisotropy functions: [inclination °, factor] points by id. */
const anisoFnsXml = (...fns: [number, number][][]) =>
  `<Functions><Material><StressStrain><AnisoFns Len="${fns.length}">${fns.map((pts, i) => `<AnisoFn><ID>${i + 1}</ID><Points Len="${pts.length}">${pts.map(([x, y]) => `<Point X="${x}" Y="${y}" />`).join("")}</Points></AnisoFn>`).join("")}</AnisoFns></StressStrain></Material></Functions>`;
// strong where the format's inclination is negative, weak where it is positive
const ANISO_FN: [number, number][] = [[-60, 1.3], [0, 1], [60, 0.8]];
const ANISO_FN_MATERIAL = "<SlopeModel>AnisotropicFn</SlopeModel><StressStrain><CAnisoFnNum>1</CAnisoFnNum><PhiAnisoFnNum>1</PhiAnisoFnNum><UnitWeight>18</UnitWeight><CohesionPrime>8</CohesionPrime><PhiPrime>28</PhiPrime></StressStrain>";

const fos = (def: SlopeDefinition, options: object = {}) => {
  const s = buildSlope(toCanonicalSlopeDefinition(def));
  // circles only: a short search, so that the import, not the search, is compared
  s.updateAnalysisOptions({ ...DEFAULT_ANALYSIS_OPTIONS, slices: 30, iterations: 300, refinedIterations: 150, compositeSurfaces: false, ...options });
  return analyseSlope(s) as number;
};

describe("ZIP", () => {
  it("reads back what it writes and reads deflated entries", async () => {
    const z = writeZip([{ name: "a.xml", data: "<x>å</x>" }, { name: "dir/b.csv", data: "1,2" }]);
    const r = await readZip(z);
    expect(new TextDecoder().decode(r.get("a.xml"))).toBe("<x>å</x>");
    expect(new TextDecoder().decode(r.get("dir/b.csv"))).toBe("1,2");
    const d = await readZip(await deflatedZip("m.xml", XML));
    expect(new TextDecoder().decode(d.get("m.xml"))).toBe(XML);
  });

  it("refuses entries above the limits before unpacking them", async () => {
    // (deflated: the total limit is on what deflated entries unpack to)
    const z = await writeZipDeflated([{ name: "a.xml", data: "x".repeat(12) }, { name: "b.xml", data: "y".repeat(8) }]);
    await expect(readZip(z, undefined, { entryBytes: 10, totalBytes: 100 })).rejects.toThrow(/a\.xml is too large to import \(1 MB unpacked; at most 1 MB\)/);
    await expect(readZip(z, undefined, { entryBytes: 20, totalBytes: 15 })).rejects.toThrow(/archive is too large to import \(its entries unpack to more than 1 MB\)/);
    // the limits count only the entries wanted
    expect((await readZip(z, (n) => n === "b.xml", { entryBytes: 20, totalBytes: 15 })).size).toBe(1);
    expect((await readZip(z, undefined, { entryBytes: 20, totalBytes: 20 })).size).toBe(2);
  });
});

describe(".gsz import", () => {
  it("refuses a model XML with a document type declaration", async () => {
    const doctype = XML.replace("<GSIData", '<!DOCTYPE GSIData [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>\n<GSIData');
    expect(() => parseGszXml(doctype)).toThrow(/DOCTYPE declaration, which a \.gsz file never has/);
    expect(() => parseGszXml(XML.replace("<GSIData", "<!doctype GSIData>\n<GSIData"))).toThrow(/DOCTYPE/);
    await expect(readGsz(writeZip([{ name: "m.xml", data: doctype }]))).rejects.toThrow(/DOCTYPE/);
  });

  it("reads the analyses, regions, materials, water, loads and search", () => {
    const f = parseGszXml(XML);
    expect(f.units).toBe("metric");
    expect(f.analyses.map((a) => a.name)).toEqual(["Short term", "Seepage"]);
    expect(f.materials.get(1)).toMatchObject({ name: "Fill", model: "MohrCoulomb", color: [255, 128, 0] });
    expect(f.materials.get(1)!.fields).not.toHaveProperty("Rf");
    const st = f.stability.get(1)!;
    expect(st.piezometric.get(1)).toEqual([[0, 6], [30, 4]]);
    expect(st.surcharges[0]).toMatchObject({ unitWeight: 20, line: [[2, 11.5], [8, 11.5]] });
    expect(st.lineLoads[0]).toMatchObject({ x: 5, y: 10, value: 40, plunge: 90 });
    expect(st.entryExit).toEqual({ left: [1, 9], right: [21, 29] });
  });

  it("builds a slope definition from one stability analysis", () => {
    const f = { ...parseGszXml(XML), results: new Map([["short term", parseSlipSurfaceCsv(CSV)]]) };
    const imp = gszToDefinition(f, 1, "Section A.gsz");
    const d = imp.definition;
    expect(imp.name).toBe("Section A");
    // outline from the edges used once
    expect(d.coordinates).toHaveLength(8);
    expect(d.coordinates).toEqual(expect.arrayContaining([[0, 3], [30, 3], [0, 0], [30, 0], [10, 10]]));
    // the layer boundary from x = 0 to x = 30 through the T-junction
    expect(d.materialBoundaries).toHaveLength(1);
    const b = d.materialBoundaries![0].coordinates;
    expect(b.map((p) => p[1])).toEqual([3, 3, 3]);
    expect(d.materials.map((m) => [m.name, m.model?.kind])).toEqual([["Fill", "mohr-coulomb"], ["Clay", "undrained"]]);
    expect(d.materials[0].color).toBe("#ff8000");
    expect(d.regionAssignments!.find((a) => a.materialName === "Clay")!.point[1]).toBeLessThan(3);
    // the fill uses the line, the clay has none (a line below the model)
    expect(d.waterTable).toEqual({ mode: "custom", value: [[0, 6], [30, 4]], followBoundary: false });
    expect(d.materials[1].waterTableId).toBe("no-water");
    expect(d.waterTables![0].coordinates[0][1]).toBeLessThan(0);
    // and the app takes it (all lines with the same free-water setting)
    expect(() => modelFromDefinition(d, { id: "x", name: "x" })).not.toThrow();
    // surcharge: 20 kN/m³ × 1.5 m above the crest = 30 kPa on x 2–8
    expect(d.udls!.every((u) => u.magnitude === 30)).toBe(true);
    expect(Math.min(...d.udls!.map((u) => u.x1))).toBe(2);
    expect(Math.max(...d.udls!.map((u) => u.x2))).toBe(8);
    expect(d.lineLoads).toEqual([{ magnitude: 40, x: 5 }]);
    expect(d.orientation).toBe("ltr");
    expect(d.analysisLimits).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 });
    expect(imp.options).toMatchObject({ method: "Morgenstern-Price", intersliceFunction: "constant", slices: 40 });
    // the file's critical circle (the sentinel factor 999 left out)
    expect(imp.reference).toMatchObject({ fos: 1.4, cx: 14, cy: 17, r: 13.5 });
    expect(d.customSearchPlanes).toEqual([{ cx: 14, cy: 17, radius: 13.5 }]);
    expect(imp.notes.join(" ")).toMatch(/Materials without a piezometric line \(Clay\)/);
    expect(Number.isFinite(fos(d, imp.options))).toBe(true);
  });

  it("does not take a surface with projected ends for a circle", () => {
    const xml = XML.replace("<NumberOfSlicesPerSlip>", '<Radius NumInc="10" UseRightAngle="true" RightAngle="30" /><NumberOfSlicesPerSlip>');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map([["short term", parseSlipSurfaceCsv(CSV)]]) }, 1);
    expect(imp.reference).toBeUndefined();
    expect(imp.notes.join(" ")).toMatch(/not a circle/);
  });

  describe("a critical surface that is not a circle", () => {
    const optimised = XML.replace("<NumberOfSlicesPerSlip>", "<IsOptimizationOn>true</IsOptimizationOn><NumberOfSlicesPerSlip>");
    const columns = (base: [number, number][]) =>
      ["XLeft,XRight,YBackBotLeft,YBackBotRight", ...base.slice(1).map((p, i) => [base[i][0], p[0], base[i][1], p[1]].join(","))].join("\n");
    const imported = async (xml: string, base?: [number, number][]) => {
      const entry = (name: string, text: string) => ({ name, data: new TextEncoder().encode(text) });
      const file = await readGsz(writeZip([
        entry("m.xml", xml),
        entry("Short term/001/slip_surface.csv", CSV),
        ...(base ? [entry("Short term/001/column_3.csv", columns(base))] : []),
      ]));
      return gszToDefinition(file, 1);
    };

    it("is added along its slices, with the centre the file reports as its axis", async () => {
      const base: [number, number][] = [[6, 9], [12, 3], [20, 2.5], [26, 5]];
      const imp = await imported(optimised, base);
      const [surface] = imp.definition.customSurfaces!;
      // (not the centre of a circle through the ends, which an optimized surface has none of)
      expect(surface.axis).toEqual([14, 17]);
      // the left end, below the ground at a crack, rises to it (crest at y = 10)
      expect(surface.points[0][0]).toBeCloseTo(6, 2);
      expect(surface.points[0][1]).toBe(10);
      expect(surface.points.slice(1)).toEqual(base);
      expect(imp.definition.customPlanesOnly).toBeUndefined();
      expect(imp.definition.customSearchPlanes).toBeUndefined();
      expect(imp.notes.join(" ")).toMatch(/not a circle; it is added as a custom surface along its slices/);
    });

    it("is converted from Imperial units, and its right end rises to the ground too", async () => {
      const imp = await imported(optimised.replace('UnitSystem="Metric"', 'UnitSystem="Imperial"'), [[6, 10], [10, 6], [15, 5]]);
      const [surface] = imp.definition.customSurfaces!;
      expect(surface.axis![0]).toBeCloseTo(14 * 0.3048, 9);
      expect(surface.axis![1]).toBeCloseTo(17 * 0.3048, 9);
      expect(surface.points).toHaveLength(4);
      expect(surface.points[0][1]).toBeCloseTo(10 * 0.3048, 9);
      // the slope at x = 15 is at y = 7.5
      expect(surface.points[3][0]).toBeCloseTo(15 * 0.3048, 2);
      expect(surface.points[3][1]).toBeCloseTo(7.5 * 0.3048, 2);
    });

    it("is left out, with a note, when the file has no slices for it", async () => {
      const imp = await imported(optimised);
      expect(imp.definition.customSurfaces).toBeUndefined();
      expect(imp.notes.join(" ")).toMatch(/is not a circle; it is not carried over/);
    });
  });

  it("says that the strength of a seismic analysis in stages is not imported", () => {
    const staged = (kh: string, strength = "EffectiveStrength") => XML.replace(/<\/SlipSurface>/, `</SlipSurface><Control><StagedPseudoStaticAnalysis>${strength}</StagedPseudoStaticAnalysis></Control><Seismic Horizontal="${kh}" />`);
    const notes = (kh: string, strength?: string) => gszToDefinition({ ...parseGszXml(staged(kh, strength)), results: new Map() }, 1).notes.join(" ");
    expect(notes("0.1")).toMatch(/strength for the seismic load from an analysis without it \("EffectiveStrength"\); that is not imported/);
    expect(notes("")).not.toMatch(/seismic/);
    expect(notes("0.1", "None")).not.toMatch(/strength for the seismic load/);
  });

  it("gives a material whose strength is a function a placeholder the model accepts", () => {
    const xml = XML.replace("<SlopeModel>UndrainedPhiZero</SlopeModel>", "<SlopeModel>MohrCoulombSpatial</SlopeModel>").replace("<Cohesion>25</Cohesion>", "<CohesionSpatialFnNum>1</CohesionSpatialFnNum>");
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.definition.materials[1].model).toMatchObject({ kind: "mohr-coulomb", cohesion: 0.001, frictionAngle: 0 });
    expect(Number.isFinite(fos(imp.definition))).toBe(true);
  });

  it("names the loads that are negative in the file and are read as if positive", () => {
    const imported = (xml: string) => gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    const note = (imp: { notes: string[] }) => imp.notes.filter((n) => /negative/.test(n));
    const down = imported(XML);
    expect(note(down)).toEqual([]);
    const up = imported(XML.replace("<Pressure>20<", "<Pressure>-20<").replace("<Value>40<", "<Value>-40<"));
    expect(note(up)).toEqual([
      "2 loads are negative in the file and read as if positive: a surcharge of −20 kN/m³ over x = 2–8, acting downward; a line load of −40 kN/m at x = 5, acting downward. Check their direction.",
    ]);
    expect(fos(up.definition, up.options)).toBe(fos(down.definition, down.options));
    expect(note(imported(XML.replace("<Value>40<", "<Value>-40<").replace('Plunge="90" Trend="0"', 'Plunge="60" Trend="90"')))).toEqual([
      "1 load is negative in the file and read as if positive: a line load of −40 kN/m at x = 5, acting at 30° from the downward vertical. Check its direction.",
    ]);
    // one normal to the ground
    expect(note(imported(XML.replace("<Pressure>20</Pressure>", "<Pressure>-20</Pressure><Direction>Normal</Direction>")))).toEqual([
      "1 load is negative in the file and read as if positive: a surcharge of −20 kN/m³ over x = 2–8, acting into the ground at right angles to it. Check its direction.",
    ]);
  });

  it("imports a surcharge normal to the ground as a load normal to it, and exports it back", async () => {
    const xml = XML.replace("<Pressure>20</Pressure>", "<Pressure>20</Pressure><Direction>Normal</Direction>");
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.definition.udls!.every((u) => u.direction === "normal")).toBe(true);
    expect(imp.notes.join(" ")).not.toMatch(/imported as vertical/);
    const model = modelFromDefinition(imp.definition, { id: "n", name: "N" });
    const { xml: out } = modelToGszXml(model);
    expect(out).toContain("<Direction>Normal</Direction>");
    const [back] = await gszImports(modelToGsz(model).bytes, "N.gsz");
    expect(back.definition.udls!.every((u) => u.direction === "normal")).toBe(true);
  });

  it("takes the file's unit weight of water into the model and exports the model's", async () => {
    expect(gszToDefinition({ ...parseGszXml(XML), results: new Map() }, 1).options.waterUnitWeight).toBeUndefined();
    const imp = gszToDefinition({ ...parseGszXml(XML.replace("<UnitWaterWeight>9.807<", "<UnitWaterWeight>9.82<")), results: new Map() }, 1);
    expect(imp.options.waterUnitWeight).toBe(9.82);
    expect(imp.notes.join(" ")).not.toMatch(/unit weight of water/);
    const model = modelFromDefinition(imp.definition, { id: "w", name: "W", options: imp.options });
    expect(modelToGszXml(model).xml).toContain("<UnitWaterWeight>9.82</UnitWaterWeight>");
    const [back] = await gszImports(modelToGsz(model).bytes, "W.gsz");
    expect(back.options.waterUnitWeight).toBe(9.82);
    // without a setting the exporter writes 9.807
    expect(modelToGszXml(modelFromDefinition(imp.definition, { id: "d", name: "D" })).xml).toContain("<UnitWaterWeight>9.807</UnitWaterWeight>");
  });

  it("takes the phreatic correction (IsPiezPhreatic) as the pore pressure head", () => {
    const withControl = (v: string) => XML.replace("<Entry>\n        <DataPoints", `<Entry>\n        <Control><IsPiezPhreatic>${v}</IsPiezPhreatic></Control>\n        <DataPoints`);
    expect(withControl("true")).not.toBe(XML);
    expect(gszToDefinition({ ...parseGszXml(withControl("true")), results: new Map() }, 1).options.porePressureHead).toBe("phreatic-correction");
    // false or absent: the default (the vertical head)
    expect(gszToDefinition({ ...parseGszXml(withControl("false")), results: new Map() }, 1).options.porePressureHead).toBeUndefined();
    expect(gszToDefinition({ ...parseGszXml(XML), results: new Map() }, 1).options.porePressureHead).toBeUndefined();
  });

  it("reads the default search (no Option) and an exit given as a point", () => {
    const xml = XML.replace("<Option>EntryExit</Option>", "")
      .replace('<RightSideLeftPt X="21" Y="5" /><RightSideRightPt X="29" Y="5" />', '<RightOption>Point</RightOption><RightSideLeftPt X="21" Y="5" />');
    const d = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1).definition;
    expect(d.analysisLimits).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 21 });
  });

  it("imports a fully specified slip surface with its axis, analyzed alone", () => {
    const xml = XML.replace('<DataPoint Number="5" X="5" Y="10" />', '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="4" Y="10" /><DataPoint Number="7" X="12" Y="4" /><DataPoint Number="8" X="24" Y="5" /><DataPoint Number="9" X="14" Y="18" />')
      .replace("<Option>EntryExit</Option>", "<Option>FullySpecified</Option><Axis ID=\"9\" /><FullySpecifiedSlips Len=\"1\"><FullySpecifiedSlip><ID>1</ID><DataPoints Len=\"3\"><DataPoint>6</DataPoint><DataPoint>7</DataPoint><DataPoint>8</DataPoint></DataPoints></FullySpecifiedSlip></FullySpecifiedSlips>");
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.definition.customSurfaces).toEqual([{ points: [[4, 10], [12, 4], [24, 5]], axis: [14, 18] }]);
    expect(imp.definition.customPlanesOnly).toBe(true);
    expect(imp.notes.join(" ")).toMatch(/fully specified slip surface is imported/);
    expect(imp.notes.join(" ")).not.toMatch(/search \("FullySpecified"\) is not imported/);
  });

  it("imports a block search: its grids as windows, its end angles as inclinations", () => {
    const xml = XML.replace('<DataPoint Number="5" X="5" Y="10" />', '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="6" Y="6" /><DataPoint Number="7" X="6" Y="3" /><DataPoint Number="8" X="10" Y="3" /><DataPoint Number="9" X="18" Y="4" /><DataPoint Number="10" X="18" Y="2" /><DataPoint Number="11" X="24" Y="2" />')
      .replace("<Option>EntryExit</Option>", '<Option>Block</Option><Block><LeftGrid Angle1="115" Angle2="135" PointUL="6" PointLL="7" PointLR="8" /><RightGrid Angle1="30" Angle2="45" PointUL="9" PointLL="10" PointLR="11" /></Block><IsOptimizationOn>true</IsOptimizationOn>');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.definition.blockSearchObjects).toEqual([
      { points: [[6, 6], [6, 3], [10, 3], [10, 6]] },
      { points: [[18, 4], [18, 2], [24, 2], [24, 4]] },
    ]);
    // 115–135° counter-clockwise from +x: the upslope end rises backwards at 45–65°
    expect(imp.options).toMatchObject({ searchMethod: "block", blockActiveAngle: [45, 65], blockPassiveAngle: [30, 45], nonCircularOptimization: true });
  });

  it("leaves the Rankine angle for block end angles outside 0–90° and reads one angle as fixed", () => {
    const xml = XML.replace('<DataPoint Number="5" X="5" Y="10" />', '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="6" Y="6" /><DataPoint Number="7" X="6" Y="3" /><DataPoint Number="8" X="10" Y="3" /><DataPoint Number="9" X="18" Y="4" /><DataPoint Number="10" X="18" Y="2" /><DataPoint Number="11" X="24" Y="2" />')
      .replace("<Option>EntryExit</Option>", '<Option>Block</Option><Block><LeftGrid Angle1="125" Angle2="" PointUL="6" PointLL="7" PointLR="8" /><RightGrid Angle1="10" Angle2="-15" PointUL="9" PointLL="10" PointLR="11" /></Block>');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.options.blockActiveAngle).toEqual([55, 55]);
    expect(imp.options.blockPassiveAngle).toBeUndefined();
    expect(imp.notes.join(" ")).toMatch(/downslope end angles of the block search \(-15° to 10° from the horizontal\) are outside 0–90°/);
  });

  it("reads an end angle the block search leaves out as 0°", () => {
    const xml = XML.replace('<DataPoint Number="5" X="5" Y="10" />', '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="6" Y="6" /><DataPoint Number="7" X="6" Y="3" /><DataPoint Number="8" X="10" Y="3" /><DataPoint Number="9" X="18" Y="4" /><DataPoint Number="10" X="18" Y="2" /><DataPoint Number="11" X="24" Y="2" />')
      .replace("<Option>EntryExit</Option>", '<Option>Block</Option><Block><LeftGrid Angle1="115" Angle2="135" PointUL="6" PointLL="7" PointLR="8" /><RightGrid Angle2="45" PointUL="9" PointLL="10" PointLR="11" /></Block>');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(parseGszXml(xml).stability.get(1)!.block!.right.angles).toEqual([0, 45]);
    expect(imp.options.blockPassiveAngle).toEqual([1, 45]);
    expect(imp.notes.join(" ")).toMatch(/downslope end angles of the block search start at 0° in the file; they start at 1° here/);
  });

  // Further stability analyses whose search takes its slip surfaces from
  // another analysis; their own (stale) entry and exit ranges differ from
  // those of analysis 1.
  const analysisXml = (id: number, name: string, parent = 1) =>
    `<Analysis><ID>${id}</ID><Name>${name}</Name><Kind>Slope stability</Kind><ParentID>${parent}</ParentID><Method>Spencer</Method><GeometryId>1</GeometryId></Analysis>`;
  const contextXml = (id: number) =>
    `<Context><AnalysisID>${id}</AnalysisID><GeometryUsesMaterials Len="2"><GeometryUsesMaterial ID="Regions-1" Entry="1" /><GeometryUsesMaterial ID="Regions-2" Entry="2" /></GeometryUsesMaterials></Context>`;
  const fromOtherItem = (id: number, inputInfo: string) =>
    `<StabilityItem><AnalysisID>${id}</AnalysisID><Entry><InitialInputInfo>${inputInfo}</InitialInputInfo><SlipSurface><Option>FromOther</Option>` +
    `<EntryExit><LeftSideLeftPt X="0" Y="10" /><LeftSideRightPt X="2" Y="10" /><RightSideLeftPt X="28" Y="5" /><RightSideRightPt X="30" Y="5" /></EntryExit></SlipSurface></Entry></StabilityItem>`;
  const path = (name: string) => `<Path path=";;&quot;${name}&quot;;(last)" />`;
  const withFromOther = (items: { id: number; name: string; parent?: number; input: string }[], base = XML) => {
    let xml = base;
    for (const a of items) {
      xml = xml
        .replace("</Analyses>", `${analysisXml(a.id, a.name, a.parent)}</Analyses>`)
        .replace("</Contexts>", `${contextXml(a.id)}</Contexts>`)
        .replace("</StabilityItems>", `${fromOtherItem(a.id, a.input)}</StabilityItems>`);
    }
    return { ...parseGszXml(xml), results: new Map() };
  };

  it("takes a FromOther search from the analysis its input names, through a chain", () => {
    const f = withFromOther([
      { id: 3, name: "Probability", input: `<Option>Parent</Option>${path("Short term")}` },
      { id: 4, name: "With load", parent: 3, input: `<Option>Other</Option>${path("Probability")}` },
    ]);
    expect(f.stability.get(3)!.inputFrom).toEqual({ option: "Parent", name: "Short term" });
    for (const id of [3, 4]) {
      const imp = gszToDefinition(f, id);
      // analysis 1's ranges, slices and direction, not the analysis's own stale ranges
      expect(imp.definition.analysisLimits).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 });
      expect(imp.definition.orientation).toBe("ltr");
      expect(imp.options.slices).toBe(40);
      expect(imp.notes.join(" ")).toMatch(/slip surface search is taken from analysis "Short term"/);
      expect(imp.notes.join(" ")).not.toMatch(/is not imported; cSlope's own search/);
    }
    // no path: the parent analysis
    const parent = gszToDefinition(withFromOther([{ id: 3, name: "Probability", input: "<Option>Parent</Option>" }]), 3);
    expect(parent.definition.analysisLimits).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 });
  });

  it("searches the whole slope, with a note, when a FromOther source is not in the file", () => {
    const imp = gszToDefinition(withFromOther([{ id: 3, name: "Probability", input: `<Option>Other</Option>${path("Gone")}` }]), 3);
    expect(imp.definition.analysisLimits).toBeUndefined();
    expect(imp.options.searchMethod).toBeUndefined();
    expect(imp.notes.join(" ")).toMatch(/takes its slip surfaces from "Gone", which the file does not give as a stability analysis; cSlope's own search over the whole slope is used/);
    // the direction is then not known either: left to the outline, not taken to be to the right
    expect(imp.definition.orientation).toBeUndefined();
    // "another" analysis without a name is not taken to be the parent
    const other = gszToDefinition(withFromOther([{ id: 3, name: "Probability", input: "<Option>Other</Option>" }]), 3);
    expect(other.definition.analysisLimits).toBeUndefined();
    expect(other.notes.join(" ")).toMatch(/from another analysis, which the file does not give/);
  });

  it("stops at a loop of FromOther searches", () => {
    const f = withFromOther([
      { id: 3, name: "Probability", input: `<Option>Other</Option>${path("With load")}` },
      { id: 4, name: "With load", parent: 3, input: `<Option>Other</Option>${path("Probability")}` },
      { id: 5, name: "Self", input: `<Option>Other</Option>${path("Self")}` },
    ]);
    for (const id of [3, 4, 5]) {
      const imp = gszToDefinition(f, id);
      expect(imp.definition.analysisLimits).toBeUndefined();
      expect(imp.notes.join(" ")).toMatch(/from other analyses in a loop .*cSlope's own search over the whole slope is used/);
    }
  });

  it("finds the results of an analysis with a slash in its name", async () => {
    const xml = XML.replace("<Name>Short term</Name>", "<Name>Short/long term</Name>");
    const imps = await gszImports(writeZip([{ name: "S.xml", data: xml }, { name: "Short&3long term/001/slip_surface.csv", data: CSV }]), "S.gsz");
    expect(imps[0].reference?.fos).toBe(1.4);
  });

  it("imports S = f(depth) from the top of the layer, with an anisotropy function", () => {
    const xml = XML.replace("<SlopeModel>MohrCoulomb</SlopeModel>", "<SlopeModel>SFnDepth</SlopeModel>")
      .replace("<CohesionPrime>", "<ShearAnisoFnNum>1</ShearAnisoFnNum><CTopOfLayer>12</CTopOfLayer><CRateOfIncrease>2</CRateOfIncrease><CohesionPrime>")
      .replace("</GSIData>", '<Functions><Material><StressStrain><AnisoFns Len="1"><AnisoFn><ID>1</ID><Points Len="3"><Point X="10" Y="1" /><Point X="-10" Y="1" /><Point X="0" Y="0.7" /></Points></AnisoFn></AnisoFns></StressStrain></Material></Functions></GSIData>');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    const m = imp.definition.materials.find((x) => x.model?.kind === "s-f-depth")!;
    expect(m.model).toMatchObject({ suRef: 12, depthRef: 0, rate: 2, depthReference: "layer-top", anisotropy: [[-10, 1], [0, 0.7], [10, 1]] });
    expect(imp.notes.join(" ")).toMatch(/anisotropy function is imported as factors interpolated linearly/);
  });

  it("imports AnisotropicFn as an anisotropic function, the inclination's sign changed to cSlope's", () => {
    for (const rtl of [false, true]) {
      const imp = gszToDefinition({ ...parseGszXml(slopeXml(rtl, ANISO_FN_MATERIAL, anisoFnsXml(ANISO_FN))), results: new Map() }, 1);
      expect(imp.definition.orientation).toBe(rtl ? "rtl" : "ltr");
      // the file's inclination is negative at the scarp, cSlope's α positive there, in both directions
      expect(imp.definition.materials[0].model).toEqual({ kind: "anisotropic-function", unitWeight: 18, cohesion: 8, frictionAngle: 28, modifierFunction: [[-60, 0.8], [0, 1], [60, 1.3]] });
      const notes = imp.notes.join(" ");
      expect(notes).not.toMatch(/Enter it by hand/);
      expect(notes).toMatch(/"Clay": the anisotropy function is imported as factors interpolated linearly between its 3 points \(the file uses a spline\), with the sign of the inclination changed/);
    }
    // an Imperial file: c in kPa
    const imperial = slopeXml(false, ANISO_FN_MATERIAL, anisoFnsXml(ANISO_FN)).replace('UnitSystem="Metric"', 'UnitSystem="Imperial"').replace("<CohesionPrime>8<", "<CohesionPrime>200<");
    const m = gszToDefinition({ ...parseGszXml(imperial), results: new Map() }, 1).definition.materials[0].model as { cohesion: number; frictionAngle: number };
    expect(m.cohesion).toBeCloseTo(200 * 0.0478802589, 9);
    expect(m.frictionAngle).toBe(28);
  });

  it("gives the same factor of safety for an AnisotropicFn slope facing right and its mirror image facing left", () => {
    const run = (rtl: boolean) => {
      const imp = gszToDefinition({ ...parseGszXml(slopeXml(rtl, ANISO_FN_MATERIAL, anisoFnsXml(ANISO_FN))), results: new Map() }, 1);
      const circle = { cx: rtl ? 16 : 14, cy: 17, radius: 13.5 };
      return { d: { ...imp.definition, customSearchPlanes: [circle], customPlanesOnly: true }, options: imp.options };
    };
    const ltr = run(false), rtl = run(true);
    const f = fos(ltr.d, ltr.options);
    expect(Number.isFinite(f)).toBe(true);
    expect(fos(rtl.d, rtl.options)).toBeCloseTo(f, 6);
    // the sign matters: the function as written in the file gives another factor of safety
    const unchanged = (d: SlopeDefinition) => ({ ...d, materials: d.materials.map((x) => ({ ...x, model: { ...x.model!, modifierFunction: ANISO_FN } as SlopeDefinition["materials"][number]["model"] })) });
    expect(Math.abs(fos(unchanged(ltr.d), ltr.options) - f)).toBeGreaterThan(0.01);
  });

  it("keeps Mohr-Coulomb with a note for an AnisotropicFn whose function is missing or differs for c and φ", () => {
    const missing = gszToDefinition({ ...parseGszXml(slopeXml(false, ANISO_FN_MATERIAL)), results: new Map() }, 1);
    expect(missing.definition.materials[0].model).toEqual({ kind: "mohr-coulomb", unitWeight: 18, cohesion: 8, frictionAngle: 28 });
    expect(missing.notes.join(" ")).toMatch(/"Clay": the strength model "AnisotropicFn" has no counterpart in the import yet; it is read as Mohr-Coulomb with c = 8.00 kPa, φ = 28°.*Enter it by hand/);
    const two = gszToDefinition({ ...parseGszXml(slopeXml(false, ANISO_FN_MATERIAL.replace("<PhiAnisoFnNum>1<", "<PhiAnisoFnNum>2<"), anisoFnsXml(ANISO_FN, [[0, 1], [45, 1.2]]))), results: new Map() }, 1);
    expect(two.definition.materials[0].model?.kind).toBe("mohr-coulomb");
    expect(two.notes.join(" ")).toMatch(/"Clay": c and φ have different anisotropy functions; cSlope's anisotropic function applies one to both\..*"Clay": the strength model "AnisotropicFn" has no counterpart/);
  });

  it("changes the sign of the inclination of an anisotropy function on an undrained strength", () => {
    const material = "<SlopeModel>UndrainedPhiZero</SlopeModel><StressStrain><ShearAnisoFnNum>1</ShearAnisoFnNum><UnitWeight>18</UnitWeight><Cohesion>30</Cohesion></StressStrain>";
    for (const rtl of [false, true]) {
      const imp = gszToDefinition({ ...parseGszXml(slopeXml(rtl, material, anisoFnsXml(ANISO_FN))), results: new Map() }, 1);
      expect(imp.definition.materials[0].model).toEqual({ kind: "undrained", unitWeight: 18, undrainedShearStrength: 30, anisotropy: [[-60, 0.8], [0, 1], [60, 1.3]] });
    }
  });

  it("imports Hoek-Brown from GSI, mi (10 when not given) and D, or from mb, s and a", () => {
    const hb = (fields: string) => XML.replace("<SlopeModel>MohrCoulomb</SlopeModel>", "<SlopeModel>HoekBrown</SlopeModel>")
      .replace("<CohesionPrime>2</CohesionPrime><PhiPrime>32</PhiPrime>", fields);
    const a = gszToDefinition({ ...parseGszXml(hb("<UniaxialCompressiveStrength>20000</UniaxialCompressiveStrength><GeologicalStrengthIndex>20</GeologicalStrengthIndex><DisturbanceFactor>1</DisturbanceFactor><IsHoekBrownDerivedCalc>true</IsHoekBrownDerivedCalc>")), results: new Map() }, 1);
    expect(a.definition.materials.find((m) => m.name === "Fill")!.model).toMatchObject({ kind: "hoek-brown", ucs: 20000, gsi: 20, mi: 10, disturbance: 1 });
    expect(a.notes.join(" ")).toMatch(/no mi in the file; 10 used/);
    const b = gszToDefinition({ ...parseGszXml(hb("<UniaxialCompressiveStrength>20000</UniaxialCompressiveStrength><HoekBrownMB>0.045</HoekBrownMB><HoekBrownS>1e-06</HoekBrownS>")), results: new Map() }, 1);
    expect(b.definition.materials.find((m) => m.name === "Fill")!.model).toMatchObject({ kind: "hoek-brown", ucs: 20000, mb: 0.045, s: 1e-6 });
  });

  it("imports anchors, nails, geosynthetics and piles (old files' reduction factors applied)", () => {
    const reinf = (body: string) => `<Reinforcements Len="1"><Reinforcement><Name>R</Name><ID>1</ID>${body}</Reinforcement></Reinforcements><StabilityItems`;
    const line = '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="10" Y="9" /><DataPoint Number="7" X="2" Y="7" />';
    const lines = '<ReinforcementLines Len="1"><ReinforcementLine ID="1" Reinforcement="1" Point1Id="6" Point2Id="7" /></ReinforcementLines></Entry>';
    const imp = (body: string) => {
      const xml = XML.replace("<StabilityItems", reinf(body)).replace('<DataPoint Number="5" X="5" Y="10" />', line).replace("</Entry>", lines);
      return gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    };
    // an anchor: bond (a stress) over π × the diameter, over the bonded length; its head on the wall
    const a = imp("<Spacing>2</Spacing><BondLength>3</BondLength><BondDiameter>0.31831</BondDiameter><TensileCapacity>2000</TensileCapacity><ReinforcementForceReductionFactor>2</ReinforcementForceReductionFactor><PulloutResistance>300</PulloutResistance><PulloutReductionFactor>1.5</PulloutReductionFactor><FofSDependent>true</FofSDependent>");
    expect(a.definition.reinforcements).toHaveLength(1);
    expect(a.definition.reinforcements![0]).toMatchObject({ x1: 10, y1: 9, x2: 2, y2: 7, tensileCapacity: 1000, spacing: 2, end1Capacity: 1000, direction: "axial", application: "passive" });
    expect(a.definition.reinforcements![0].pullout).toMatchObject({ kind: "bond", bondedLength: 3 });
    expect((a.definition.reinforcements![0].pullout as { strength: number }).strength).toBeCloseTo(200, 3);
    expect(a.notes.join(" ")).toMatch(/Distributed reinforcement forces/);
    // a nail without a plate: bond along all of it, nothing at the head
    const n = imp("<Type>Nail</Type><Spacing>2</Spacing><BondDiameter>0.31831</BondDiameter><Tensile>200</Tensile><PulloutResistance>66.7</PulloutResistance><ForceDistribution>Concentrated</ForceDistribution>");
    expect(n.definition.reinforcements![0]).toMatchObject({ end1Capacity: 0, application: "active" });
    expect(n.definition.reinforcements![0].pullout).not.toHaveProperty("bondedLength");
    expect(n.notes.join(" ")).not.toMatch(/Distributed/);
    // a geosynthetic with the pullout from the overburden; along the slip surface
    const g = imp("<Type>Geosynthetic</Type><CalculatedPulloutResistance>true</CalculatedPulloutResistance><InterfaceShearAngle>21</InterfaceShearAngle><SurfaceAreaFactor>1</SurfaceAreaFactor><Tensile>120</Tensile><PlateCapacity>120</PlateCapacity><ForceOrientation>1</ForceOrientation>");
    expect(g.definition.reinforcements![0]).toMatchObject({ tensileCapacity: 120, end1Capacity: 120, direction: "tangent", pullout: { kind: "interface", adhesion: 0, scaleFactor: 1, minEmbedment: 0 } });
    // a surface area factor of 1 (one face): half the friction, and no coverage, which the app's model does not take
    const gp = g.definition.reinforcements![0].pullout as { frictionAngle: number };
    expect(Math.tan((gp.frictionAngle * Math.PI) / 180)).toBeCloseTo(0.5 * Math.tan((21 * Math.PI) / 180), 12);
    expect(gp).not.toHaveProperty("coverage");
    expect(g.notes.join(" ")).toMatch(/surface area factor 1 .* times 0\.5/);
    expect(() => modelFromDefinition(g.definition, { id: "m", name: "m" })).not.toThrow();
    expect(g.notes.join(" ")).toMatch(/scale factor α = 1 and no minimum embedment/);
    expect(g.definition.reinforcements![0]).not.toHaveProperty("spacing");
    // a pile: its shear force along the slip surface; an anchor with shear adds one
    const p = imp("<Type>Pile</Type><Shear>50</Shear>");
    expect(p.definition.reinforcements).toBeUndefined();
    expect(p.definition.piles).toEqual([{ x1: 10, y1: 9, x2: 2, y2: 7, force: 50, direction: "tangent", application: "active" }]);
    const s = imp("<Spacing>2</Spacing><Tensile>1000</Tensile><Shear>25</Shear>");
    expect(s.definition.reinforcements).toHaveLength(1);
    expect(s.definition.piles![0]).toMatchObject({ force: 25, spacing: 2 });
    // a user-defined force is not imported
    const u = imp("<Type>UserDefined</Type><ReinfForceVsDistanceFnNum>1</ReinfForceVsDistanceFnNum>");
    expect(u.definition.reinforcements).toBeUndefined();
    expect(u.notes.join(" ")).toMatch(/user-defined force/);
  });

  it("takes the circle's centre from its slices when the file reports the moment axis", async () => {
    const { circleFromColumns } = await import("./gsz-read");
    // a circle centred (40, 23), radius 26.5, from x 14.2 to 20
    const y = (x: number) => 23 - Math.sqrt(26.5 ** 2 - (x - 40) ** 2);
    const csv = ["ColumnNum,XLeft,XRight,YBackBotLeft,YBackBotRight", `1,14.2,15,${y(14.2)},${y(15)}`, `2,15,20,${y(15)},${y(20)}`].join("\n");
    const c = circleFromColumns(csv, 26.5)!;
    expect(c[0]).toBeCloseTo(40, 9);
    expect(c[1]).toBeCloseTo(23, 9);
  });

  it("imports SHANSEP with its OCR spline, shear-normal functions, B-bar pore pressure and seismic coefficients", () => {
    const fns = `<Functions><Material><Fn2Ds Len="1"><Fn2D><ID>1</ID><Function>Spline(OutputParam=OverconsolidationRatio,InputParam=Y,Smooth=100,Tension=100,SlopeBefore=0,SlopeAfter=0,LogInput=false,LogOutput=false)</Function><Points Len="2"><Point X="2" Y="2" /><Point X="0" Y="1" /></Points></Fn2D></Fn2Ds><StressStrain><StrengthFns Len="1"><StrengthFn><ID>1</ID><Function>Spline(OutputParam=ShearStress,InputParam=NormalStress,Smooth=100,Tension=100,SlopeBefore=Calc,SlopeAfter=Calc,LogInput=false,LogOutput=false)</Function><Points Len="3"><Point X="0" Y="0" /><Point X="50" Y="30" /><Point X="100" Y="50" /></Points></StrengthFn></StrengthFns></StressStrain></Material></Functions><StabilityItems`;
    const clay = (body: string) =>
      XML.replace("<StabilityItems", fns)
        .replace(/<Material><ID>2<\/ID><Name>Clay<\/Name><SlopeModel>UndrainedPhiZero<\/SlopeModel>\s*<StressStrain><UnitWeight>17<\/UnitWeight><Cohesion>25<\/Cohesion><\/StressStrain><\/Material>/, `<Material><ID>2</ID><Name>Clay</Name>${body}</Material>`);
    const shansep = gszToDefinition({ ...parseGszXml(clay("<SlopeModel>SHANSEP</SlopeModel><StressStrain><UnitWeight>17</UnitWeight><SlopeUndrainedStrengthModel>Custom</SlopeUndrainedStrengthModel><OCRFnNum>1</OCRFnNum><NCUndrainedStrengthRatio>0.3</NCUndrainedStrengthRatio><SHANSEPExponent>0.8</SHANSEPExponent></StressStrain>")), results: new Map() }, 1);
    expect(shansep.definition.materials.find((m) => m.name === "Clay")!.model).toEqual({ kind: "shansep", unitWeight: 17, ratio: 0.3, exponent: 0.8, ocrByElevation: [[0, 1], [2, 2]], spline: { startSlope: 0, endSlope: 0 } });
    const sn = gszToDefinition({ ...parseGszXml(clay("<SlopeModel>ShearNormalFn</SlopeModel><StressStrain><UnitWeight>17</UnitWeight><StrengthFnNum>1</StrengthFnNum></StressStrain>")), results: new Map() }, 1);
    expect(sn.definition.materials.find((m) => m.name === "Clay")!.model).toEqual({ kind: "shear-normal", unitWeight: 17, points: [[0, 0], [50, 30], [100, 50]], spline: {} });
    // B-bar: the fill raises the clay's pore pressure; seismic coefficients
    const bb = XML.replace("<Option>PiezoSurface</Option>", "<Option>PiezoSurfaceBbar</Option>")
      .replace("<SlipSurface>", '<MaterialUsesBBarParams Len="2"><MaterialUsesBBarParam><ID>1</ID><Entry IsIncluded="true" /></MaterialUsesBBarParam><MaterialUsesBBarParam><ID>2</ID><Entry Function="1" /></MaterialUsesBBarParam></MaterialUsesBBarParams><Seismic Horizontal="0.1" Vertical="-0.05" /><SlipSurface>');
    const b = gszToDefinition({ ...parseGszXml(bb), results: new Map() }, 1);
    expect(b.definition.materials.find((m) => m.name === "Fill")!.model).toMatchObject({ bBarLoad: true });
    expect(b.definition.materials.find((m) => m.name === "Clay")!.model).toMatchObject({ bBar: 1 });
    expect(b.options).toMatchObject({ seismicHorizontal: 0.1, seismicVertical: -0.05 });
  });

  it("imports and exports a tension crack at a limiting angle", async () => {
    // The file's angle is counter-clockwise from +x: 120° for sliding to
    // the right is a base inclination of 60° (the format's own example).
    const xml = XML.replace("<SlipSurface>", "<TensionCrack><TensionOption>Angle</TensionOption><Angle>120</Angle><PctFilledWithWater>0.5</PctFilledWithWater></TensionCrack><SlipSurface>");
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.options).toMatchObject({ tensionCrackAngle: 60, tensionCrackWater: 0.5 });
    expect(imp.notes.join(" ")).not.toMatch(/tension crack/);
    const model = modelFromDefinition(imp.definition, { id: "c", name: "C", options: imp.options });
    const written = modelToGszXml(model).xml;
    expect(written).toMatch(/<Angle>120<\/Angle>/);
    const [back] = await gszImports(modelToGsz(model).bytes, "C.gsz");
    expect(back.options).toMatchObject({ tensionCrackAngle: 60, tensionCrackWater: 0.5 });
    // Sliding to the left: the angle is the inclination itself.
    const rtl = gszToDefinition({ ...parseGszXml(xml.replace("LeftToRight", "RightToLeft")), results: new Map() }, 1);
    expect(rtl.options.tensionCrackAngle).toBeUndefined();
    expect(rtl.notes.join(" ")).toMatch(/tension crack angle 120°/);
    const rtl62 = gszToDefinition({ ...parseGszXml(xml.replace("LeftToRight", "RightToLeft").replace("<Angle>120", "<Angle>62")), results: new Map() }, 1);
    expect(rtl62.options.tensionCrackAngle).toBe(62);
  });

  it("exports B̄ and the fill flag with the B-bar option, and reads them back", async () => {
    const imp = gszToDefinition({ ...parseGszXml(XML), results: new Map() }, 1);
    expect(imp.definition.waterTable).toBeDefined();
    const [first, ...rest] = imp.definition.materials;
    const def = { ...imp.definition, materials: [{ ...first, model: { ...first.model!, bBar: 0.7 } }, ...rest.map((m) => ({ ...m, model: { ...m.model!, bBarLoad: true } }))] };
    const model = modelFromDefinition(def, { id: "b", name: "B", options: imp.options });
    const { xml, notes } = modelToGszXml(model);
    expect(xml).toMatch(/<Option>PiezoSurfaceBbar<\/Option>/);
    expect(xml).toMatch(/<Entry BBar="0.7" \/>/);
    expect(notes.join(" ")).toMatch(/B̄ is written as a value/);
    const [back] = await gszImports(modelToGsz(model).bytes, "B.gsz");
    expect(back.definition.materials[0].model).toMatchObject({ bBar: 0.7 });
    if (rest.length > 0) expect(back.definition.materials[1].model).toMatchObject({ bBarLoad: true });
  });

  it("reports a strength model it cannot read and keeps its parameters", () => {
    const xml = XML.replace("<SlopeModel>UndrainedPhiZero</SlopeModel>", "<SlopeModel>SHANSEP</SlopeModel>");
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.notes.join(" ")).toMatch(/"Clay": the strength model "SHANSEP" has no counterpart.*Cohesion = 25/);
  });

  it("imports φb (UnsatPhiB) and the line's cap on the suction", () => {
    const xml = XML.replace("<PhiPrime>32</PhiPrime>", "<PhiPrime>32</PhiPrime><UnsatPhiB>15</UnsatPhiB>").replace(
      "<DataPoint>2</DataPoint></DataPoints></PiezometricSurface>",
      "<DataPoint>2</DataPoint></DataPoints><CapSuction>true</CapSuction><MaxSuction>50</MaxSuction></PiezometricSurface>",
    );
    const f = parseGszXml(xml);
    expect(f.stability.get(1)!.piezometricMaxSuction.get(1)).toBe(50);
    const imp = gszToDefinition({ ...f, results: new Map() }, 1);
    expect(imp.definition.materials[0].model).toMatchObject({ kind: "mohr-coulomb", phiB: 15, maxSuction: 50 });
    expect(imp.notes.join(" ")).not.toMatch(/suction/);
    // the strength from suction raises the factor of safety
    const without = gszToDefinition({ ...parseGszXml(XML), results: new Map() }, 1);
    expect(fos(imp.definition)).toBeGreaterThan(fos(without.definition));
    // a line without a cap: no maximum
    const uncapped = gszToDefinition({ ...parseGszXml(xml.replace("<CapSuction>true</CapSuction>", "<CapSuction>false</CapSuction>")), results: new Map() }, 1);
    expect(uncapped.definition.materials[0].model).toEqual({ kind: "mohr-coulomb", unitWeight: 19, cohesion: 2, frictionAngle: 32, phiB: 15 });
  });

  it("names a suction strength it does not import", () => {
    // φb on a material without a piezometric line, and suction from a function
    const xml = XML.replace("<SlopeModel>UndrainedPhiZero</SlopeModel>", "<SlopeModel>MohrCoulomb</SlopeModel>")
      .replace("<Cohesion>25</Cohesion>", "<CohesionPrime>25</CohesionPrime><PhiPrime>0</PhiPrime><UnsatPhiB>10</UnsatPhiB>")
      .replace("<StressStrain><UnitWeight>19</UnitWeight>", "<StressStrain><SlopeSuctionModel>Function</SlopeSuctionModel><UnitWeight>19</UnitWeight>");
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    const [fill, clay] = imp.definition.materials.map((m) => m.model!);
    expect(fill).not.toHaveProperty("phiB");
    expect(clay).not.toHaveProperty("phiB");
    const notes = imp.notes.join(" ");
    expect(notes).toMatch(/"Fill": the strength from suction is given by a function/);
    expect(notes).toMatch(/"Clay": φb = 10° without a piezometric line/);
  });

  it("converts an Imperial file", () => {
    const xml = XML.replace('UnitSystem="Metric"', 'UnitSystem="Imperial"');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.definition.coordinates).toEqual(expect.arrayContaining([[30 * 0.3048, 0]]));
    expect(imp.definition.materials[1].model).toMatchObject({ unitWeight: 17 * 0.157087463, undrainedShearStrength: 25 * 0.0478802589 });
  });

  const withLimits = (limits: string, xml = XML) => xml.replace("<NumberOfSlicesPerSlip>40</NumberOfSlicesPerSlip>", `<NumberOfSlicesPerSlip>40</NumberOfSlicesPerSlip>${limits}`);

  it("imports the minimum slip volume as the smallest sliding area and the minimum depth, with a note", () => {
    const imp = gszToDefinition({ ...parseGszXml(withLimits("<MinimumVolume>1</MinimumVolume><MinimumDepth>0.5</MinimumDepth>")), results: new Map() }, 1);
    expect(parseGszXml(withLimits("<MinimumVolume>1</MinimumVolume>")).stability.get(1)!.minimumVolume).toBe(1);
    expect(imp.options).toMatchObject({ minSlipArea: 1, minSlipDepth: 0.5 });
    expect(imp.notes).toContain("The file's minimum slip volume (1 m²) and minimum slip depth (0.5 m) are carried over.");
    // one of them: one limit in the line
    const volume = gszToDefinition({ ...parseGszXml(withLimits("<MinimumVolume>0.1</MinimumVolume>")), results: new Map() }, 1);
    expect(volume.options.minSlipArea).toBe(0.1);
    expect(volume.options.minSlipDepth).toBeUndefined();
    expect(volume.notes).toContain("The file's minimum slip volume (0.1 m²) is carried over.");
    // Imperial: a volume per unit width in ft², the depth in ft
    const ft = gszToDefinition({ ...parseGszXml(withLimits("<MinimumVolume>35.3147</MinimumVolume><MinimumDepth>1</MinimumDepth>", XML.replace('UnitSystem="Metric"', 'UnitSystem="Imperial"'))), results: new Map() }, 1);
    expect(ft.options.minSlipArea).toBe(3.28084);
    expect(ft.options.minSlipDepth).toBe(0.3048);
    expect(ft.notes).toContain("The file's minimum slip volume (3.28084 m²) and minimum slip depth (0.3048 m) are carried over.");
  });

  it("sets no limit and no note when the file has none or gives 0", () => {
    for (const xml of [XML, withLimits("<MinimumVolume>0</MinimumVolume><MinimumDepth>0</MinimumDepth>"), withLimits('<MinimumVolume Missing="true" /><MinimumDepth />')]) {
      const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
      expect(imp.options).not.toHaveProperty("minSlipArea");
      expect(imp.options).not.toHaveProperty("minSlipDepth");
      expect(imp.notes.join(" ")).not.toMatch(/minimum slip/);
    }
  });

  it("gives an analysis whose search is FromOther the other analysis's limits", () => {
    // analysis 1 has both limits; analysis 3 has none of its own and takes its slip surfaces from 1
    const f = withFromOther([{ id: 3, name: "Probability", input: `<Option>Parent</Option>${path("Short term")}` }], withLimits("<MinimumVolume>2</MinimumVolume><MinimumDepth>1.5</MinimumDepth>"));
    expect(f.stability.get(3)!.minimumVolume).toBeUndefined();
    const imp = gszToDefinition(f, 3);
    expect(imp.options).toMatchObject({ minSlipArea: 2, minSlipDepth: 1.5 });
    expect(imp.notes).toContain("The file's minimum slip volume (2 m²) and minimum slip depth (1.5 m) are carried over.");
  });

  it("keeps every point of an analysis's point list that repeats a number: the repeat takes its position as its number", () => {
    // the analysis's points 1–5, then 6, 6 (the seventh), 8 and 9–11; the block grids refer to 6–11
    const xml = XML.replace('<DataPoint Number="5" X="5" Y="10" />', '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="6" Y="6" /><DataPoint Number="6" X="6" Y="3" /><DataPoint Number="8" X="10" Y="3" /><DataPoint Number="9" X="18" Y="4" /><DataPoint Number="10" X="18" Y="2" /><DataPoint Number="11" X="24" Y="2" />')
      .replace("<Option>EntryExit</Option>", '<Option>Block</Option><Block><LeftGrid Angle1="115" Angle2="135" PointUL="6" PointLL="7" PointLR="8" /><RightGrid Angle1="30" Angle2="45" PointUL="9" PointLL="10" PointLR="11" /></Block>');
    const f = parseGszXml(xml);
    const st = f.stability.get(1)!;
    expect(st.block?.left).toMatchObject({ ul: [6, 6], ll: [6, 3], lr: [10, 3] });
    // the points the water, load and surcharge refer to are read as before
    expect(st.piezometric.get(1)).toEqual([[0, 6], [30, 4]]);
    expect(st.lineLoads[0]).toMatchObject({ x: 5, y: 10 });
    const imp = gszToDefinition({ ...f, results: new Map() }, 1);
    expect(imp.definition.blockSearchObjects).toEqual([
      { points: [[6, 6], [6, 3], [10, 3], [10, 6]] },
      { points: [[18, 4], [18, 2], [24, 2], [24, 4]] },
    ]);
    // the geometry's points by ID are read as before: a repeated ID is the last point with it
    const geometry = parseGszXml(XML.replace('<Point ID="9" X="15" Y="3" />', '<Point ID="8" X="15" Y="3" />'));
    expect(geometry.geometries.get(1)!.points.get(8)).toEqual([15, 3]);
    expect(geometry.geometries.get(1)!.points.has(9)).toBe(false);
  });

  it("imports every stability analysis of a ZIP and skips the seepage one", async () => {
    const bytes = writeZip([{ name: "Section A.xml", data: XML }, { name: "Short term/001/slip_surface.csv", data: CSV }]);
    const imps = await gszImports(bytes, "Section A.gsz");
    expect(imps).toHaveLength(1);
    expect(imps[0].reference?.fos).toBe(1.4);
    await expect(readGsz(new Uint8Array([1, 2, 3]))).rejects.toThrow(/Not a \.gsz/);
  });

  it("reads a version 8 file (2012) and imports the analyses it can", async () => {
    // GeometryItems instead of Geometries, RegionUsesMaterials, SlopeItems
    // with SlipEntryExit and piezometric lines on the geometry's points,
    // no water items, SlipRadius in the results.
    const v8 = `<?xml version="1.0"?>
<GSIData Version="8.16">
  <Analyses Len="2">
    <Analysis><ID>1</ID><Name>Wet</Name><Kind>Slope stability</Kind><Method>Bishop</Method></Analysis>
    <Analysis><ID>2</ID><Name>Empty</Name><Kind>Slope stability</Kind><Method>Bishop</Method></Analysis>
  </Analyses>
  <Contexts Len="2">
    <Context><AnalysisID>1</AnalysisID><RegionUsesMaterials Len="1"><RegionUsesMaterial ID="1" UsesID="1" /></RegionUsesMaterials></Context>
    <Context><AnalysisID>2</AnalysisID></Context>
  </Contexts>
  <GeometryItems>
    <Points Len="6">
      <Point ID="1" X="0" Y="10" /><Point ID="2" X="10" Y="10" /><Point ID="3" X="20" Y="5" />
      <Point ID="4" X="30" Y="5" /><Point ID="5" X="30" Y="0" /><Point ID="6" X="0" Y="0" />
      <Point ID="7" X="0" Y="8" /><Point ID="8" X="30" Y="4" />
    </Points>
    <Regions Len="1"><Region><ID>1</ID><PointIDs>1,2,3,4,5,6</PointIDs></Region></Regions>
  </GeometryItems>
  <Materials Len="1">
    <Material><ID>1</ID><Name>Clay</Name><SlopeModel>MohrCoulomb</SlopeModel>
      <StressStrain><UnitWeight>18</UnitWeight><CohesionPrime>8</CohesionPrime><PhiPrime>25</PhiPrime></StressStrain></Material>
  </Materials>
  <SlopeItems Len="1">
    <SlopeItem><AnalysisID>1</AnalysisID><Entry>
      <SlipEntryExit>
        <LeftSideLeftPt X="1" Y="10" /><LeftSideRightPt X="9" Y="10" />
        <RightOption>Point</RightOption><RightSideLeftPt X="20" Y="5" />
      </SlipEntryExit>
      <PiezometricLines Len="1"><PiezometricLine><ID>1</ID><DataPoints Len="2"><DataPoint>7</DataPoint><DataPoint>8</DataPoint></DataPoints></PiezometricLine></PiezometricLines>
      <MaterialUsesPiezs Len="1"><MaterialUsesPiez ID="1" UsesID="1" /></MaterialUsesPiezs>
    </Entry></SlopeItem>
  </SlopeItems>
</GSIData>`;
    const csv = "SlipNum,SlipFOS,SlipCenterX,SlipCenterY,SlipRadius,SlipVolume,SlipWeight\n1,1.31,18,20,16,40,720\n";
    const imps = await gszImports(writeZip([{ name: "Old.xml", data: v8 }, { name: "Wet/001/slip_surface.csv", data: csv }]), "Old.gsz");
    expect(imps).toHaveLength(1);
    const [imp] = imps;
    expect(imp.definition.coordinates).toHaveLength(6);
    expect(imp.definition.materials.map((m) => m.name)).toEqual(["Clay"]);
    expect(imp.definition.waterTable?.value).toEqual([[0, 8], [30, 4]]);
    expect(imp.definition.analysisLimits).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 20, exitRightX: 20 });
    expect(imp.options.method).toBe("Bishop");
    expect(imp.reference).toMatchObject({ fos: 1.31, cx: 18, cy: 20, r: 16 });
    // the analysis without materials is named, not a reason to fail
    expect(imp.notes.join(" ")).toMatch(/Not imported: Analysis "Empty" assigns no material/);
  });
});

describe(".gsz export", () => {
  const def: SlopeDefinition = {
    orientation: "ltr",
    coordinates: [[0, 0], [0, 10], [10, 10], [20, 5], [30, 5], [30, 0]],
    materials: [
      { name: "Fill", color: "#ff8000", model: { kind: "mohr-coulomb", unitWeight: 19, cohesion: 2, frictionAngle: 32 } },
      { name: "Clay", model: { kind: "undrained", unitWeight: 17, undrainedShearStrength: 25 } },
    ],
    materialBoundaries: [{ coordinates: [[0, 3], [30, 3]], materialName: "" }],
    regionAssignments: [{ point: [5, 6], materialName: "Fill" }, { point: [5, 1], materialName: "Clay" }],
    waterTable: { mode: "custom", value: [[0, 6], [30, 4]] },
    udls: [{ magnitude: 20, x1: 2, x2: 8 }],
    lineLoads: [{ magnitude: 40, x: 5 }],
    analysisLimits: { entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 },
  };
  const model = modelFromDefinition(def, { id: "m", name: "Section A", options: { method: "Morgenstern-Price", intersliceFunction: "constant" } });

  it("writes the regions, materials, water, loads and search, and reads back the same slope", async () => {
    const { bytes, notes } = modelToGsz(model);
    const [imp] = await gszImports(bytes, "Section A.gsz");
    const d = imp.definition;
    expect(d.materials.map((m) => [m.name, m.model?.kind])).toEqual([["Fill", "mohr-coulomb"], ["Clay", "undrained"]]);
    expect(d.udls!.every((u) => Math.abs(u.magnitude - 20) < 1e-9)).toBe(true);
    expect(d.lineLoads).toEqual([{ magnitude: 40, x: 5 }]);
    expect(d.analysisLimits).toEqual(def.analysisLimits);
    expect(imp.options).toMatchObject({ method: "Morgenstern-Price", intersliceFunction: "constant" });
    expect(notes.join(" ")).toMatch(/surcharges/);
    // the same factor of safety
    const opts = { method: "Morgenstern-Price", intersliceFunction: "constant" };
    expect(fos(d, opts)).toBeCloseTo(fos(def, opts), 6);
  });

  it("writes the direction and point of inclined line loads, and reads back the same angle and y", async () => {
    const inclined = modelFromDefinition(
      {
        ...def,
        lineLoads: [
          { magnitude: 40, x: 5 },
          { magnitude: 30, x: 4, angle: 30 },
          { magnitude: 25, x: 0, angle: 60, y: 7.5 },
          { magnitude: 20, x: 25, angle: -45, y: 5 },
          { magnitude: 10, x: 12, angle: 120 },
        ],
      },
      { id: "m", name: "Section A" },
    );
    // the import into the model keeps the angle and the point
    expect(inclined.lineLoads[2]).toMatchObject({ angle: 60, y: 7.5 });
    const { xml } = modelToGszXml(inclined);
    expect(xml).toContain(`<Direction Plunge="90" Trend="0" />`);
    expect(xml).toContain(`<Direction Plunge="60" Trend="90" />`);
    expect(xml).toContain(`<Direction Plunge="45" Trend="270" />`);
    expect(xml).toContain(`<Direction Plunge="-30" Trend="90" />`);
    const [imp] = await gszImports(modelToGsz(inclined).bytes, "Section A.gsz");
    const back = imp.definition.lineLoads!;
    expect(back[0]).toEqual({ magnitude: 40, x: 5 });
    // without a point given: on the ground at x
    expect(back[1].angle).toBeCloseTo(30, 9);
    expect(back[1].y).toBeCloseTo(10, 9);
    expect(back[2].angle).toBeCloseTo(60, 9);
    expect(back[2].y).toBeCloseTo(7.5, 9);
    expect(back[3].angle).toBeCloseTo(-45, 9);
    expect(back[3].y).toBeCloseTo(5, 9);
    expect(back[4].angle).toBeCloseTo(120, 9);
    expect(back[4].x).toBeCloseTo(12, 9);
  });

  it("writes φb as UnsatPhiB and the maximum suction on the line, and reads them back", async () => {
    const withPhiB = (maxSuction?: number) => ({
      ...model,
      materials: model.materials.map((x, i) =>
        i === 0 ? { ...x, model: { ...x.model, phiB: 15, ...(maxSuction !== undefined ? { maxSuction } : {}) } as typeof x.model } : x,
      ),
    });
    const { xml } = modelToGszXml(withPhiB(50));
    const { bytes } = modelToGsz(withPhiB(50));
    expect(xml).toContain("<UnsatPhiB>15</UnsatPhiB>");
    expect(xml).toContain("<CapSuction>true</CapSuction>");
    expect(xml).toContain("<MaxSuction>50</MaxSuction>");
    const [imp] = await gszImports(bytes, "Section A.gsz");
    expect(imp.definition.materials[0].model).toMatchObject({ phiB: 15, maxSuction: 50 });
    // without a maximum: no cap on the line
    expect(modelToGszXml(withPhiB()).xml).toContain("<CapSuction>false</CapSuction>");
    expect(modelToGszXml(model).xml).not.toContain("UnsatPhiB");
  });

  it("keeps a rapid drawdown from the definition, and notes that it is not written", () => {
    const rd = modelFromDefinition(
      {
        ...def,
        materials: [
          { ...def.materials[0], model: { kind: "mohr-coulomb", unitWeight: 19, cohesion: 2, frictionAngle: 32, drawdownStrength: { cohesion: 5, frictionAngle: 18 } } },
          def.materials[1],
        ],
        rapidDrawdown: { waterBefore: [[0, 9], [30, 9]] },
      },
      { id: "m", name: "Section A" },
    );
    expect(rd.piezometricLine.rapidDrawdown).toEqual({ waterBefore: [[0, 9], [30, 9]] });
    expect(rd.materials[0].model).toMatchObject({ drawdownStrength: { cohesion: 5, frictionAngle: 18 } });
    expect(modelToGszXml(rd).notes.join(" ")).toMatch(/Rapid drawdown: the three-stage analysis is not written/);
    // without the analysis: only the envelopes are left out
    const plain = { ...rd, piezometricLine: { ...rd.piezometricLine, rapidDrawdown: undefined } };
    expect(modelToGszXml(plain).notes.join(" ")).toMatch(/drawdown strengths \(R envelope, cR, φR\) of the materials are not written/);
  });

  it("names what it cannot write", () => {
    const m = { ...model, materials: model.materials.map((x, i) => (i === 1 ? { ...x, model: { kind: "s-f-depth", unitWeight: 17, suRef: 10, depthRef: 0, rate: 1.5 } as const } : x)) };
    const { xml, notes } = modelToGszXml(m);
    expect(xml).toContain("<SlopeModel>UndrainedPhiZero</SlopeModel>");
    expect(notes.join(" ")).toMatch(/"Clay": strength as a function of depth is written as undrained with its reference Su \(10 kPa\)/);
  });

  it("writes a region around a lens as pieces without holes, so that no regions overlap, and reads back the same slope", async () => {
    const lens = {
      ...def,
      materials: [...def.materials, { name: "Lens", model: { kind: "mohr-coulomb", unitWeight: 20, cohesion: 0, frictionAngle: 36 } }],
      materialBoundaries: [...def.materialBoundaries!, { coordinates: [[6, 5], [9, 5], [9, 8], [6, 8], [6, 5]], materialName: "" }],
      regionAssignments: [...def.regionAssignments!, { point: [7.5, 6.5], materialName: "Lens" }],
    } as SlopeDefinition;
    const m = modelFromDefinition(lens, { id: "m", name: "Lens", options: { method: "Bishop" } });
    const { xml, notes } = modelToGszXml(m);
    expect(notes.join(" ")).not.toMatch(/hole/);
    const file = parseGszXml(xml);
    const geo = file.geometries.get(1)!;
    const area = (ids: number[]) => Math.abs(ids.reduce((s, id, i) => {
      const p = geo.points.get(id)!, q = geo.points.get(ids[(i + 1) % ids.length])!;
      return s + p[0] * q[1] - q[0] * p[1];
    }, 0)) / 2;
    const areas = [...geo.regions.entries()].map(([id, ids]) => ({ material: file.regionMaterials.get(1)!.get(id)!, area: area(ids) }));
    // the regions tile the outline (225 m²); the fill around the lens is in two pieces, the lens 9 m²
    expect(areas.reduce((s, r) => s + r.area, 0)).toBeCloseTo(225, 9);
    expect(areas.filter((r) => r.material === 1)).toHaveLength(2);
    expect(areas.filter((r) => r.material === 3).map((r) => r.area)).toEqual([expect.closeTo(9, 9)]);
    const [imp] = await gszImports(modelToGsz(m).bytes, "Lens.gsz");
    // the same slope on a circle through the lens: the same factor of safety as with the cuts
    // between the pieces of fill drawn as boundaries (the slices also break there), and within 0.1 % without
    const onCircle = (d: SlopeDefinition) => fos({ ...d, customSearchPlanes: [{ cx: 16, cy: 18, radius: 15 }], customPlanesOnly: true }, { method: "Bishop" });
    const cut = { ...lens, materialBoundaries: [...lens.materialBoundaries!, { coordinates: [[7.5, 3], [7.5, 5]], materialName: "" }, { coordinates: [[7.5, 8], [7.5, 10]], materialName: "" }] } as SlopeDefinition;
    expect(onCircle(imp.definition)).toBeCloseTo(onCircle(cut), 6);
    expect(Math.abs(onCircle(imp.definition) / onCircle(lens) - 1)).toBeLessThan(1e-3);
  });

  it("writes the phreatic correction as IsPiezPhreatic and reads it back; nothing for the vertical head", async () => {
    const corrected = { ...model, options: { ...model.options, porePressureHead: "phreatic-correction" as const } };
    expect(modelToGszXml(corrected).xml).toContain("<Control>\n          <IsPiezPhreatic>true</IsPiezPhreatic>\n        </Control>");
    const [imp] = await gszImports(modelToGsz(corrected).bytes, "P.gsz");
    expect(imp.options.porePressureHead).toBe("phreatic-correction");
    // the default: no Control block, as before
    expect(modelToGszXml(model).xml).not.toContain("<Control>");
    expect(modelToGszXml({ ...model, options: { ...model.options, porePressureHead: "vertical" as const } }).xml).not.toContain("<Control>");
    const [plain] = await gszImports(modelToGsz(model).bytes, "P.gsz");
    expect(plain.options.porePressureHead).toBeUndefined();
  });

  it("writes the seismic coefficients and reads them back", async () => {
    const quake = { ...model, options: { ...model.options, seismicHorizontal: 0.15, seismicVertical: 0.05 } };
    expect(modelToGszXml(quake).xml).toContain(`<Seismic Horizontal="0.15" Vertical="0.05" />`);
    const [imp] = await gszImports(modelToGsz(quake).bytes, "Q.gsz");
    expect(imp.options).toMatchObject({ seismicHorizontal: 0.15, seismicVertical: 0.05 });
    // none: blank, as the format's files write it
    expect(modelToGszXml(model).xml).toContain(`<Seismic Horizontal="" Vertical="" />`);
    const [dry] = await gszImports(modelToGsz(model).bytes, "Q.gsz");
    expect(dry.options.seismicHorizontal).toBeUndefined();
  });

  it("writes given circles and surfaces analyzed alone as fully specified slip surfaces, and notes them when the model also searches", async () => {
    const circle = { cx: 16, cy: 18, radius: 15 };
    const onCircle = modelFromDefinition({ ...def, customSearchPlanes: [circle], customPlanesOnly: true }, { id: "m", name: "C", options: { method: "Bishop" } });
    const { xml, notes } = modelToGszXml(onCircle);
    expect(xml).toContain("<Option>FullySpecified</Option>");
    expect(xml).toMatch(/<Axis ID="\d+" \/>/);
    expect(notes.join(" ")).toMatch(/custom circle is written as fully specified slip surfaces along the circle/);
    const [imp] = await gszImports(modelToGsz(onCircle).bytes, "C.gsz");
    expect(imp.definition.customPlanesOnly).toBe(true);
    const [surface] = imp.definition.customSurfaces!;
    expect(surface.axis).toEqual([16, 18]);
    // the points are on the circle and reach above the ground at both ends
    expect(surface.points.every(([x, y]) => Math.abs(Math.hypot(x - 16, y - 18) - 15) < 1e-9)).toBe(true);
    // a polyline in 2° steps: the factor of safety of the circle within 0.2 %
    const f0 = fos({ ...def, customSearchPlanes: [circle], customPlanesOnly: true }, { method: "Bishop" });
    expect(Math.abs(fos(imp.definition, { method: "Bishop" }) / f0 - 1)).toBeLessThan(2e-3);
    // a surface: its points, no axis
    const pts: [number, number][] = [[4, 10], [12, 4], [22, 3.5], [27, 5]];
    const onSurface = modelFromDefinition({ ...def, customSurfaces: [{ points: pts }], customPlanesOnly: true }, { id: "m", name: "S" });
    const [back] = await gszImports(modelToGsz(onSurface).bytes, "S.gsz");
    expect(back.definition.customSurfaces).toEqual([{ points: pts }]);
    // with the search as well: not written, with a note
    const both = modelFromDefinition({ ...def, customSearchPlanes: [circle], customPlanesOnly: false }, { id: "m", name: "B" });
    const out = modelToGszXml(both);
    expect(out.xml).not.toContain("FullySpecified");
    expect(out.notes.join(" ")).toMatch(/custom slip surfaces are not written/);
  });

  it("writes SHANSEP with its ratio, exponent and OCR (a function of elevation), and reads it back with the same factor of safety", async () => {
    const withClay = (clay: object) => {
      const d = { ...def, materials: [def.materials[0], { name: "Clay", model: { kind: "shansep", unitWeight: 17, ...clay } }] } as SlopeDefinition;
      return { d, m: modelFromDefinition(d, { id: "m", name: "Shansep", options: { method: "Bishop" } }) };
    };
    const back = async (clay: object) => {
      const { d, m } = withClay(clay);
      const { xml, notes } = modelToGszXml(m);
      const [imp] = await gszImports(modelToGsz(m).bytes, "S.gsz");
      return { d, xml, notes, imp, model: imp.definition.materials[1].model };
    };
    // OCR 1: Su/σ′v constant
    const one = await back({ ratio: 0.25, exponent: 0.8 });
    expect(one.xml).toContain("<SlopeModel>SHANSEP</SlopeModel>");
    expect(one.xml).toContain("<TauSigmaRatio>0.25</TauSigmaRatio>");
    expect(one.xml).not.toContain("SlopeUndrainedStrengthModel");
    expect(one.model).toMatchObject({ kind: "shansep", unitWeight: 17, ratio: 0.25, ocr: 1 });
    expect(fos(one.imp.definition, { method: "Bishop" })).toBeCloseTo(fos(one.d, { method: "Bishop" }), 6);
    // a constant OCR: a flat function of elevation
    const two = await back({ ratio: 0.25, exponent: 0.8, ocr: 2 });
    expect(two.xml).toContain("<SlopeUndrainedStrengthModel>Custom</SlopeUndrainedStrengthModel>");
    expect(two.xml).toContain("<NCUndrainedStrengthRatio>0.25</NCUndrainedStrengthRatio>");
    expect(two.xml).toContain("<SHANSEPExponent>0.8</SHANSEPExponent>");
    expect(two.xml).toMatch(/<Functions>\s*<Material>\s*<Fn2Ds Len="1">\s*<Fn2D>\s*<ID>1<\/ID>/);
    expect(two.xml).toContain("<Function>Linear(OutputParam=OverconsolidationRatio,InputParam=Y,SlopeBefore=0,SlopeAfter=0)</Function>");
    expect(two.model).toMatchObject({ kind: "shansep", ratio: 0.25, exponent: 0.8, ocrByElevation: [[0, 2], [10, 2]] });
    expect(fos(two.imp.definition, { method: "Bishop" })).toBeCloseTo(fos(two.d, { method: "Bishop" }), 6);
    // OCR against elevation, with a spline
    const byY = await back({ ratio: 0.3, exponent: 0.85, ocrByElevation: [[0, 3], [2, 1.5], [3, 1]], spline: { startSlope: 0, endSlope: 0 } });
    expect(byY.xml).toContain("<Function>Spline(OutputParam=OverconsolidationRatio,InputParam=Y,Smooth=100,Tension=100,SlopeBefore=0,SlopeAfter=0,LogInput=false,LogOutput=false)</Function>");
    expect(byY.model).toMatchObject({ ratio: 0.3, exponent: 0.85, ocrByElevation: [[0, 3], [2, 1.5], [3, 1]], spline: { startSlope: 0, endSlope: 0 } });
    expect(fos(byY.imp.definition, { method: "Bishop" })).toBeCloseTo(fos(byY.d, { method: "Bishop" }), 6);
    // Su as a function of σ′v
    const su = await back({ ratio: 0.25, suByStress: [[0, 5], [50, 15], [100, 28]] });
    expect(su.xml).toContain("<SlopeUndrainedStrengthModel>Function</SlopeUndrainedStrengthModel>");
    expect(su.model).toMatchObject({ suByStress: [[0, 5], [50, 15], [100, 28]] });
    expect(fos(su.imp.definition, { method: "Bishop" })).toBeCloseTo(fos(su.d, { method: "Bishop" }), 6);
    // POP: not written, with a note
    const pop = await back({ ratio: 0.25, pop: 20 });
    expect(pop.notes.join(" ")).toMatch(/"Clay": the POP of its SHANSEP strength is not written/);
    expect(pop.model).toMatchObject({ ratio: 0.25, ocr: 1 });
  });

  it("writes an anisotropic function as AnisotropicFn with the format's sign of the inclination, and reads it back with the same factor of safety", async () => {
    const clay = { kind: "anisotropic-function", unitWeight: 17, cohesion: 6, frictionAngle: 24, modifierFunction: [[-45, 0.8], [0, 1], [60, 1.4]] } as const;
    for (const orientation of ["ltr", "rtl"] as const) {
      const coordinates = orientation === "ltr" ? def.coordinates : def.coordinates.map(([x, y]) => [30 - x, y] as [number, number]);
      const d = {
        ...def,
        orientation,
        coordinates,
        materials: [def.materials[0], { name: "Clay", model: clay }],
        materialBoundaries: [{ coordinates: [[0, 3], [30, 3]], materialName: "" }],
        regionAssignments: [{ point: [orientation === "ltr" ? 5 : 25, 6], materialName: "Fill" }, { point: [5, 1], materialName: "Clay" }],
        waterTable: { mode: "custom", value: orientation === "ltr" ? [[0, 6], [30, 4]] : [[0, 4], [30, 6]] },
        udls: [],
        lineLoads: [],
        analysisLimits: orientation === "ltr" ? def.analysisLimits : { entryLeftX: 21, entryRightX: 29, exitLeftX: 1, exitRightX: 9 },
      } as SlopeDefinition;
      const m = modelFromDefinition(d, { id: "a", name: "Aniso", options: { method: "Bishop" } });
      const { xml, notes } = modelToGszXml(m);
      expect(xml).toContain("<SlopeModel>AnisotropicFn</SlopeModel>");
      expect(xml).toMatch(/<CAnisoFnNum>1<\/CAnisoFnNum>\s*<PhiAnisoFnNum>1<\/PhiAnisoFnNum>\s*<UnitWeight>17<\/UnitWeight>\s*<CohesionPrime>6<\/CohesionPrime>\s*<PhiPrime>24<\/PhiPrime>/);
      expect(xml).toMatch(/<Functions>\s*<Material>\s*<StressStrain>\s*<AnisoFns Len="1">\s*<AnisoFn>\s*<ID>1<\/ID>/);
      expect(xml).toContain("<Function>Linear(OutputParam=ModifierFactor,InputParam=Inclination,SlopeBefore=0,SlopeAfter=0)</Function>");
      expect(xml).toMatch(/<Point X="-60" Y="1.4" \/>\s*<Point X="0" Y="1" \/>\s*<Point X="45" Y="0.8" \/>/);
      expect(notes.join(" ")).not.toMatch(/"Clay"/);
      const [imp] = await gszImports(modelToGsz(m).bytes, "A.gsz");
      expect(imp.definition.orientation ?? "ltr").toBe(orientation);
      expect(imp.definition.materials[1].model).toEqual(clay);
      const circle = { cx: orientation === "ltr" ? 14 : 16, cy: 17, radius: 13.5 };
      const alone = (x: SlopeDefinition) => ({ ...x, customSearchPlanes: [circle], customPlanesOnly: true });      expect(fos(alone(imp.definition), { method: "Bishop" })).toBeCloseTo(fos(alone(d), { method: "Bishop" }), 6);
    }
  });

  it("writes what the format's files leave out only when it differs from their default, in their order", async () => {
    const parse = (xml: string) => new DOMParser().parseFromString(xml, "application/xml");
    const { xml } = modelToGszXml(model);
    // the entry and exit search and sliding to the right are not written
    expect(xml).not.toContain("<Option>EntryExit</Option>");
    expect(xml).not.toContain("DirectionOfSlip");
    // a vertical surcharge has no direction
    expect(xml).not.toMatch(/<Surcharge>[\s\S]*<Direction>/);
    const doc = parse(xml);
    const tags = (el: Element | null | undefined) => Array.from(el?.children ?? []).map((c) => c.tagName);
    expect(tags(doc.querySelector("Material"))).toEqual(["ID", "Color", "Name", "SlopeModel", "StressStrain"]);
    expect(tags(doc.querySelector("StabilityItem > Entry"))).toEqual(["DataPoints", "SlipSurface", "LineLoadPoints", "Surcharges", "Seismic", "PiezometricSurfaces", "MaterialUsesPiezs"]);
    expect(tags(doc.querySelector("Surcharge"))).toEqual(["ID", "DataPoints", "Pressure"]);
    // read back: the search, sliding to the right
    const [imp] = await gszImports(modelToGsz(model).bytes, "A.gsz");
    expect(imp.definition.analysisLimits).toEqual(def.analysisLimits);
    expect(imp.definition.orientation ?? "ltr").toBe("ltr");
    // also where the ground is higher at the right end
    const fall = { ...def, orientation: "ltr" as const, analysisLimits: undefined, coordinates: [[0, 0], [0, 2], [6, 9], [12, 9], [20, 5], [30, 5], [30, 0]] as [number, number][] };
    expect(modelFromDefinition({ ...fall, orientation: undefined }, { id: "m", name: "D" }).orientation).toBe("rtl");
    const [dike] = await gszImports(modelToGsz(modelFromDefinition(fall, { id: "m", name: "D" })).bytes, "D.gsz");
    expect(dike.definition.orientation).toBe("ltr");
    // a circle that meets the ground at the height of its center ends there: x keeps increasing
    const level = { ...def, analysisLimits: undefined, waterTable: undefined, udls: [], lineLoads: [], coordinates: [[0, 0], [0, 10], [10, 10], [20, 5], [30, 5], [30, 0]] as [number, number][], customSearchPlanes: [{ cx: 14, cy: 10, radius: 7 }], customPlanesOnly: true };
    const [circle] = await gszImports(modelToGsz(modelFromDefinition(level, { id: "m", name: "C" })).bytes, "C.gsz");
    const line = circle.definition.customSurfaces![0].points;
    expect(line[0]).toEqual([7, 10]);
    expect(line.every((p, i) => i === 0 || p[0] > line[i - 1][0])).toBe(true);
    // a circle whose lowest point lies in the air before the toe keeps its part in the ground
    const steep = { ...level, coordinates: [[0, 0], [0, 10], [10, 10], [12, 5], [30, 5], [30, 0]] as [number, number][], customSearchPlanes: [{ cx: 16, cy: 14, radius: 9 }] };
    const [outside] = await gszImports(modelToGsz(modelFromDefinition(steep, { id: "m", name: "O" })).bytes, "O.gsz");
    const part = outside.definition.customSurfaces![0].points;
    expect(part.length).toBeGreaterThan(8);
    expect(part[0][1]).toBeGreaterThanOrEqual(10);
    expect(fos(outside.definition, { method: "Bishop" })).toBeCloseTo(fos(steep, { method: "Bishop" }), 2);
    // sliding to the left is written, and read back
    const rtl = modelFromDefinition({ ...def, orientation: "rtl", coordinates: def.coordinates.map(([x, y]) => [30 - x, y] as [number, number]).reverse(), analysisLimits: undefined }, { id: "m", name: "L" });
    expect(modelToGszXml(rtl).xml).toContain("<DirectionOfSlip>RightToLeft</DirectionOfSlip>");
    const [left] = await gszImports(modelToGsz(rtl).bytes, "L.gsz");
    expect(left.definition.orientation).toBe("rtl");
    // dry: no pore pressure option and no empty lists
    const dry = modelFromDefinition({ ...def, waterTable: undefined, udls: [], lineLoads: [] }, { id: "m", name: "D" });
    const dryXml = modelToGszXml(dry).xml;
    expect(dryXml).not.toContain("ResultInputInfo");
    expect(tags(parse(dryXml).querySelector("StabilityItem > Entry"))).toEqual(["SlipSurface", "Seismic"]);
    const [d] = await gszImports(modelToGsz(dry).bytes, "D.gsz");
    expect(d.definition.waterTable).toBeUndefined();
  });

  it("writes the minimum slip area and depth as the minimum volume and depth, and reads them back; nothing without them", async () => {
    const limited = { ...model, options: { ...model.options, minSlipArea: 2.5, minSlipDepth: 0.75 } };
    const { xml } = modelToGszXml(limited);
    expect(xml).toContain("<MinimumVolume>2.5</MinimumVolume>");
    expect(xml).toContain("<MinimumDepth>0.75</MinimumDepth>");
    const [imp] = await gszImports(modelToGsz(limited).bytes, "M.gsz");
    expect(imp.options).toMatchObject({ minSlipArea: 2.5, minSlipDepth: 0.75 });
    // without them (absent, 0 or none): the same file as before, the two lines aside
    const plain = modelToGszXml(model).xml;
    expect(plain).not.toMatch(/MinimumVolume|MinimumDepth/);
    expect(xml.replace("          <MinimumVolume>2.5</MinimumVolume>\n          <MinimumDepth>0.75</MinimumDepth>\n", "")).toBe(plain);
    expect(modelToGszXml({ ...model, options: { ...model.options, minSlipArea: null, minSlipDepth: 0 } }).xml).toBe(plain);
    const [back] = await gszImports(modelToGsz(model).bytes, "M.gsz");
    expect(back.options).not.toHaveProperty("minSlipArea");
  });

  it("notes that the direction convention of an inclined line load is unverified", () => {
    const inclined = { ...model, lineLoads: [{ ...model.lineLoads[0], angle: 30 }] };
    expect(modelToGszXml(inclined).notes.join(" ")).toMatch(/direction convention of the format is unverified/);
    expect(modelToGszXml(model).notes.join(" ")).not.toMatch(/unverified/);
  });
});

describe(".gsz export: anisotropy of the undrained strength", () => {
  const aniso: [number, number][] = [[0, 1], [60, 0.7]];
  const kinds: [string, (anisotropy?: [number, number][]) => MaterialModel][] = [
    ["undrained", (anisotropy) => ({ kind: "undrained", unitWeight: 17, undrainedShearStrength: 25, anisotropy })],
    ["s-f-depth", (anisotropy) => ({ kind: "s-f-depth", unitWeight: 17, suRef: 20, depthRef: 0, rate: 1.5, depthReference: "layer-top", anisotropy })],
    ["s-f-datum", (anisotropy) => ({ kind: "s-f-datum", unitWeight: 17, suRef: 20, yRef: 0, rate: 1.5, anisotropy })],
    ["shansep", (anisotropy) => ({ kind: "shansep", unitWeight: 17, ratio: 0.25, exponent: 0.8, anisotropy })],
  ];
  const withClay = (clay: MaterialModel) =>
    modelFromDefinition(
      {
        orientation: "ltr",
        coordinates: [[0, 0], [0, 10], [10, 10], [20, 5], [30, 5], [30, 0]],
        materials: [{ name: "Clay", model: clay }],
        materialBoundaries: [],
        regionAssignments: [{ point: [5, 3], materialName: "Clay" }],
      },
      { id: "m", name: "Anisotropy" },
    );
  const anisoNotes = (clay: MaterialModel) => modelToGszXml(withClay(clay)).notes.filter((n) => /anisotropy/.test(n));

  it.each(kinds)("notes once that the anisotropy of %s is not written", (_kind, make) => {
    expect(anisoNotes(make(aniso))).toEqual(['Material "Clay": the anisotropy of the undrained strength is not written.']);
  });

  it.each(kinds)("gives no anisotropy note for %s without anisotropy or with an empty list", (_kind, make) => {
    expect(anisoNotes(make())).toEqual([]);
    expect(anisoNotes(make([]))).toEqual([]);
  });
});

describe(".gsz import: the optimization of an entry and exit search", () => {
  const optimised = XML.replace("<NumberOfSlicesPerSlip>", "<IsOptimizationOn>true</IsOptimizationOn><NumberOfSlicesPerSlip>");
  const note = /optimizes the critical surface after the search; the non-circular optimization is turned on/;

  it("turns the non-circular optimization on, with a line in the import message", () => {
    expect(optimised).not.toBe(XML);
    const imp = gszToDefinition({ ...parseGszXml(optimised), results: new Map([["short term", parseSlipSurfaceCsv(CSV)]]) }, 1);
    expect(imp.options.nonCircularOptimization).toBe(true);
    expect(imp.definition.analysisLimits).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 });
    expect(imp.notes.join(" ")).toMatch(note);
    // the file's critical surface is optimized, not a circle: not carried over
    expect(imp.reference).toBeUndefined();
    expect(imp.notes.join(" ")).toMatch(/not a circle/);
  });

  it("leaves it off without the flag or with the flag false", () => {
    for (const xml of [XML, XML.replace("<NumberOfSlicesPerSlip>", "<IsOptimizationOn>false</IsOptimizationOn><NumberOfSlicesPerSlip>")]) {
      const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
      expect(imp.options.nonCircularOptimization).toBeUndefined();
      expect(imp.notes.join(" ")).not.toMatch(note);
    }
  });

  it("follows the analysis a FromOther search takes its slip surfaces from", () => {
    // analysis 3 takes its slip surfaces from its parent, "Short term"
    const withOther = (base: string, own: string) =>
      base
        .replace("</Analyses>", "<Analysis><ID>3</ID><Name>Probability</Name><Kind>Slope stability</Kind><ParentID>1</ParentID><Method>Spencer</Method><GeometryId>1</GeometryId></Analysis></Analyses>")
        .replace("</Contexts>", '<Context><AnalysisID>3</AnalysisID><GeometryUsesMaterials Len="2"><GeometryUsesMaterial ID="Regions-1" Entry="1" /><GeometryUsesMaterial ID="Regions-2" Entry="2" /></GeometryUsesMaterials></Context></Contexts>')
        .replace("</StabilityItems>", `<StabilityItem><AnalysisID>3</AnalysisID><Entry><InitialInputInfo><Option>Parent</Option></InitialInputInfo><SlipSurface><Option>FromOther</Option>${own}<EntryExit><LeftSideLeftPt X="0" Y="10" /><LeftSideRightPt X="2" Y="10" /><RightSideLeftPt X="28" Y="5" /><RightSideRightPt X="30" Y="5" /></EntryExit></SlipSurface></Entry></StabilityItem></StabilityItems>`);
    const on = gszToDefinition({ ...parseGszXml(withOther(optimised, "")), results: new Map() }, 3);
    expect(on.options.nonCircularOptimization).toBe(true);
    expect(on.notes.join(" ")).toMatch(note);
    // its own flag counts too: a published file optimizes the critical surface
    // of an analysis that does not, and its result is the optimized surface
    const own = gszToDefinition({ ...parseGszXml(withOther(XML, "<IsOptimizationOn>true</IsOptimizationOn>")), results: new Map([["probability", parseSlipSurfaceCsv(CSV)]]) }, 3);
    expect(own.options.nonCircularOptimization).toBe(true);
    expect(own.notes.join(" ")).toMatch(note);
    expect(own.definition.customSearchPlanes).toBeUndefined();
    // and one between them in a chain: 4 takes them from 3, which takes them from 1
    const chain = withOther(XML, "<IsOptimizationOn>true</IsOptimizationOn>")
      .replace("</Analyses>", "<Analysis><ID>4</ID><Name>Last</Name><Kind>Slope stability</Kind><ParentID>3</ParentID><Method>Spencer</Method><GeometryId>1</GeometryId></Analysis></Analyses>")
      .replace("</Contexts>", '<Context><AnalysisID>4</AnalysisID><GeometryUsesMaterials Len="2"><GeometryUsesMaterial ID="Regions-1" Entry="1" /><GeometryUsesMaterial ID="Regions-2" Entry="2" /></GeometryUsesMaterials></Context></Contexts>')
      .replace("</StabilityItems>", "<StabilityItem><AnalysisID>4</AnalysisID><Entry><InitialInputInfo><Option>Parent</Option></InitialInputInfo><SlipSurface><Option>FromOther</Option></SlipSurface></Entry></StabilityItem></StabilityItems>");
    expect(gszToDefinition({ ...parseGszXml(chain), results: new Map() }, 4).options.nonCircularOptimization).toBe(true);
    const off = gszToDefinition({ ...parseGszXml(withOther(XML, "")), results: new Map() }, 3);
    expect(off.options.nonCircularOptimization).toBeUndefined();
    expect(off.notes.join(" ")).not.toMatch(note);
  });

  it("leaves the block search as it was: the option on, without the line", () => {
    const xml = XML.replace('<DataPoint Number="5" X="5" Y="10" />', '<DataPoint Number="5" X="5" Y="10" /><DataPoint Number="6" X="6" Y="6" /><DataPoint Number="7" X="6" Y="3" /><DataPoint Number="8" X="10" Y="3" /><DataPoint Number="9" X="18" Y="4" /><DataPoint Number="10" X="18" Y="2" /><DataPoint Number="11" X="24" Y="2" />')
      .replace("<Option>EntryExit</Option>", '<Option>Block</Option><Block><LeftGrid Angle1="115" Angle2="135" PointUL="6" PointLL="7" PointLR="8" /><RightGrid Angle1="30" Angle2="45" PointUL="9" PointLL="10" PointLR="11" /></Block><IsOptimizationOn>true</IsOptimizationOn>');
    const imp = gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1);
    expect(imp.options).toMatchObject({ searchMethod: "block", nonCircularOptimization: true });
    expect(imp.definition.analysisLimits).toBeUndefined();
    expect(imp.notes.join(" ")).not.toMatch(note);
  });

  it("writes the flag for an entry and exit search with the option on, and a round trip keeps it", async () => {
    const imp = gszToDefinition({ ...parseGszXml(optimised), results: new Map() }, 1);
    const model = modelFromDefinition(imp.definition, { id: "o", name: "O", options: imp.options });
    expect(model.options.nonCircularOptimization).toBe(true);
    expect(modelToGszXml(model).xml).toContain("<IsOptimizationOn>true</IsOptimizationOn>");
    const [back] = await gszImports(modelToGsz(model).bytes, "O.gsz");
    expect(back.options.nonCircularOptimization).toBe(true);
    // off: not written
    const plain = modelFromDefinition(imp.definition, { id: "p", name: "P" });
    expect(modelToGszXml(plain).xml).not.toMatch(/IsOptimizationOn/);
    const [plainBack] = await gszImports(modelToGsz(plain).bytes, "P.gsz");
    expect(plainBack.options.nonCircularOptimization).toBeUndefined();
  });
});

describe(".gsz import: an entry or exit given as a point", () => {
  const RANGES = '<LeftSideLeftPt X="1" Y="10" /><LeftSideRightPt X="9" Y="10" />\n            <RightSideLeftPt X="21" Y="5" /><RightSideRightPt X="29" Y="5" />';
  const withEntryExit = (inner: string) => {
    expect(XML).toContain(RANGES);
    return XML.replace(RANGES, inner);
  };
  const limits = (xml: string) => gszToDefinition({ ...parseGszXml(xml), results: new Map() }, 1).definition.analysisLimits;

  it("takes the first point of a side with option Point, also when the file has a second point for it", () => {
    // the right side (the exit, sliding left to right)
    expect(limits(withEntryExit(`<RightOption>Point</RightOption>${RANGES}`))).toEqual({ entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 21 });
    // the left side (the entry)
    expect(limits(withEntryExit(`<LeftOption>Point</LeftOption>${RANGES}`))).toEqual({ entryLeftX: 1, entryRightX: 1, exitLeftX: 21, exitRightX: 29 });
    // both
    expect(limits(withEntryExit(`<LeftOption>Point</LeftOption><RightOption>Point</RightOption>${RANGES}`))).toEqual({ entryLeftX: 1, entryRightX: 1, exitLeftX: 21, exitRightX: 21 });
  });

  it("keeps a side with option Range, or without an option, as a range", () => {
    const range = { entryLeftX: 1, entryRightX: 9, exitLeftX: 21, exitRightX: 29 };
    expect(limits(withEntryExit(`<LeftOption>Range</LeftOption><RightOption>Range</RightOption>${RANGES}`))).toEqual(range);
    expect(limits(XML)).toEqual(range);
  });

  it("takes a side with option Point and no second point as that point", () => {
    expect(limits(withEntryExit('<LeftOption>Point</LeftOption><LeftSideLeftPt X="3" Y="10" /><RightOption>Point</RightOption><RightSideLeftPt X="24" Y="5" />'))).toEqual({ entryLeftX: 3, entryRightX: 3, exitLeftX: 24, exitRightX: 24 });
  });
});
