# cslope

Slope stability analysis in Python: the engine of the cSlope app, compiled
from Rust.

- **Limit equilibrium**: Bishop, Janbu and Morgenstern-Price; circular,
  composite, non-circular (optimised) and block searches; water tables and
  waternets, loads, reinforcement and piles, seismic coefficients, partial
  factors, rapid drawdown; a 3D correction of the factor of safety.
- **Finite elements**: strength reduction (associated, non-associated and
  Davis flow rules) with adaptive meshes, and the lower and upper bounds of
  limit analysis.
- **Reliability**: Taylor series and Monte Carlo.

One wheel per platform (Linux x86_64 and aarch64, macOS, Windows x64) for
CPython 3.10 and later. Its only dependencies are pypdfium2 and Pillow, for the
result sheet as PNG.

## Install

```
pip install cslope                         # or "cslope[numpy]" for the finite element arrays as numpy arrays
cslope info                                # versions of the package, the engine and the schemas
```

Or run it without installing, with uv: `uvx cslope info`.

Or build it from the source, with Rust installed (the version in
`packages/engine-rs/rust-toolchain.toml`):

```
git clone https://github.com/ZilanCiftci/cslope
cd cslope/packages/engine-rs/crates/cslope-py
pip install maturin==1.15.0
maturin build --release --out dist
pip install dist/cslope-*.whl
```

## Use

### Projects and models, as objects

Open a project saved by the cSlope app, or build one from nothing; change,
run and save it, and the app opens it with the results current:

```python
import cslope

p = cslope.Project.open("site.cslp")
m = p.model("Section A")
print(m.result.fos, m.result_is_current)        # the saved result, no run needed
m.material("Clay").su = 35
r = m.analyze()                                 # as the app runs it
print(r.fos, r.fos_label, r.critical_surface["text"])
r.to_csv("slices.csv")                          # the app's slice table
r.plot("sheet.pdf")                             # the app's PDF sheet (or "sheet.png")
r.show()                                        # the sheet in a window
p.save()

p = cslope.Project()
m = p.add_model("Section B")                    # the app's defaults (Morgenstern-Price, 30 slices)
m.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
sand = m.add_material("Sand", c=0, phi=32, gamma=19, gamma_sat=20)
clay = m.add_material("Clay", su=25, gamma=17, gamma_sat=18)
m.add_interior_boundary([(0, 8), (50, 8)])
m.assign(sand, at=(5, 12))
m.assign(clay, at=(25, 3))
m.add_piezometric_line([(0, 12), (15, 11), (35, 5), (50, 5)])
m.add_distributed_load(x=(3, 10), q=20)
m.search_limits(entry=(2, 14), exit=(20, 45))
print(m.analyze().fos)
p.save("site-b.cslp")
```

The names are the app's: Exterior, Interior boundaries, Materials, Assign,
Piezometric lines, Distributed loads, Line loads, Reinforcement, Search
limits, Custom surfaces, Options (`m.options.method = "Bishop"`). Units: m,
kPa, kN/m, kN/m³ and degrees. `m.definition` and `m.save_definition(path)`
give the model as an analysis document, the JSON below.

A result whose model changed since it was computed is out of date
(`m.result_is_current` is `False`, and the app marks it so); `save` leaves
it out unless the model was run again, so a file never shows an F for a
model it was not computed for.

The examples in the repository
([examples/](https://github.com/ZilanCiftci/cslope/tree/main/packages/engine-rs/crates/cslope-py/examples))
build a project, change and run it again, and read its results; the tests
run each of them.

### Analysis documents, for agents and scripts

An analysis document is one model and its options as JSON:
`{"format": "cslope-analysis", "formatVersion": 1, "definition": {...},
"options": {...}}`. The builder `cslope.build.Definition` writes one with
the same names and checks each value as it is given; the `cslope` command
validates and runs it:

```python
from cslope.build import Definition

d = Definition(orientation="ltr")            # slides to the right
d.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
d.add_material("Silty sand", c=5, phi=30, gamma=19, gamma_sat=20)
d.search_limits(entry=(2, 15), exit=(30, 48))
d.save("slope.json")                         # validates, then writes
```

```
cslope validate slope.json                   # each issue with its path in the document
cslope analyze slope.json --json             # the summary and the full result
```

The skill for AI agents
([skills/cslope](https://github.com/ZilanCiftci/cslope/tree/main/skills/cslope))
follows this path: it asks for the soil parameters, the safety class and η
rather than assuming them, and forwards the summary unchanged.

### The engine's functions

Models and options are plain dicts, in the JSON shape the cSlope app saves
(camelCase keys); results come back as dicts the same way. Lengths in m,
forces in kN, stresses in kPa, angles in degrees.

```python
import cslope

slope = {
    "coordinates": [[0, 0], [0, 15], [15, 15], [35, 5], [50, 5], [50, 0]],
    "materials": [
        {"name": "Soil", "model": {"kind": "mohr-coulomb", "unitWeight": 19,
                                   "cohesion": 5, "frictionAngle": 30}},
    ],
}

result = cslope.analyze(slope, {"method": "Morgenstern-Price"})
print(result["minFOS"])                      # factor of safety
print(result["criticalSurface"]["cx"],       # the critical circle
      result["criticalSurface"]["radius"])
print(len(result["criticalSlices"]))         # its slices, with forces
```

Check a model before running it, and read what F is afterwards:

```python
issues = cslope.validate(slope)              # [] when valid; else dicts with
for i in issues:                             # path, code, message, severity
    print(i["severity"], i["path"], i["message"])

summary = cslope.summarize(result)
print(summary["fos"], summary["fosLabel"])   # "factor of safety" or, with
print(summary["method"])                     # partial factors, "over-design factor"
```

Without options, `analyze` uses the app's defaults for a new model
(Morgenstern-Price, 30 slices, 1000 + 500 trial surfaces, composite
surfaces; `cslope.default_options()`). **Changed:** earlier versions used the
engine's own defaults (Bishop, 25 slices, circles only), which `Slope` still
uses. `analyze` also takes an analysis document, the model and its options
in one dict: `{"format": "cslope-analysis", "formatVersion": 1,
"definition": {...}, "options": {...}}`.

A parameter study:

```python
from cslope.examples import simple_slope

for phi in range(20, 41, 5):
    r = cslope.analyze(simple_slope(friction_angle=phi), {"method": "Bishop"})
    print(f"phi = {phi:2d}  F = {r['minFOS']:.3f}")
```

### Functions

| | |
|---|---|
| `analyze(definition, options=None, *, both_directions=False, progress=None, threads=None, cancel=None)` | Limit equilibrium analysis: `AnalysisResult` (`analyse` is the same function) |
| `fem_summary(definition, settings, *, bounds=False, progress=None, cancel=None, arrays="array")` | Finite element analysis as the app runs it: `FemResultSummary` |
| `reliability(definition, options, variables, reliability, *, progress=None, threads=None, cancel=None)` | Taylor series or Monte Carlo: `ReliabilityResult` |
| `to_canonical(definition)` | The definition turned to slide towards +x |
| `model_to_definition(model, *, normalize=True)` | The engine's definition of a model of a project file (`cslope.project`), as the app makes it after opening the file |
| `normalize_model(model)` | A model of a project file as the app reads it on open (the fields the analysis takes, and complete options) |
| `Project.open(path)`, `Project()`, `Project.save(path)` | A `.cslp` project file opened (or a new one), its models (`Model`) changed, run and saved as the app saves it; a result whose model changed since is dropped on save |
| `validate(doc_or_definition, options=None)` | The issues of a model: `[{"path", "code", "message", "severity"}]`, JSON pointers such as `/materials/1/model/undrainedShearStrength` |
| `summarize(result, options=None)` | What a result means: `fos`, `fosLabel`, `valueBasis`, `partialFactors`, `method`, `criticalSurface`, `warnings`, `nonConverged`, `bothDirections`, `engineBuild` |
| `swedish_partial_factors(safety_class, eta_cu, eta_drained, variable_load_base)` | The `partialFactors` of the options in Swedish practice |
| `default_options()` | The defaults of `analyze` (the app's) |
| `schema(name="analysis-document")`, `SCHEMA_NAMES`, `SCHEMA_VERSION` | The JSON schemas of the input and the results |
| `validate_material_model(model)` | The errors of a material model (empty: valid) |
| `Slope(definition)` | A slope analysed in place: `update_analysis_options`, `analyse`, `search` (every trial surface), `result()`, `fem(options)` |

The package has type hints: `TypedDict`s for the shapes, generated from the
JSON schemas. The schemas are stricter than the engine (no unknown keys,
JSON numbers, integers for counts); `validate` checks against them and adds
the rules of the model (every region assigned, boundaries that reach the
outline, loads and water within the model, `unitWeightSat` below the water).
Deprecated: `waterTable.followBoundary` (use `freeWater`, its opposite) and
`materialBoundaries[].materialName` (use `regionAssignments`).

`analyse`, `fem_summary`, `reliability` and `Slope` run `validate` first and
refuse what it calls an error, with a `cslope.InvalidDefinition` (a
`ValueError`; `issues` lists them) that names the value by its path:
`/waterTable/mode: The water table's mode "Custom" is not "height", "depth"
or "custom": the engine leaves it out.` Warnings stop nothing. Two errors
still run: `slices`, `iterations` and `refinedIterations` outside their range
are moved to its nearest end and a number of slices that is not whole is
rounded (the result's warnings give the value used), and a region without a
material takes the first one, as in the app. **Changed:** earlier versions
ran on what the engine could read. A definition that names its materials with
`materialBoundaries[].materialName` only no longer runs: leave `materialName`
out and give `regionAssignments` instead, a point inside each region and its
material, for example `"regionAssignments": [{"point": [1, 8], "materialName":
"Sand"}, {"point": [1, 2], "materialName": "Clay"}]`. A coordinate that is not a finite number (`math.nan`,
`math.inf`) is refused before anything else, with a `cslope.EngineError` that
names the value by the same path: `The value at
/waternet/headLines/0/points/2/0 is NaN: it must be a finite number.` This
holds for the outline, the material boundaries, the region assignments, the
water lines and the waternet, the loads, the ends of reinforcement and
piles, the search limits, the custom surfaces and the block search objects,
also of an earlier stage.

They also refuse, naming the option and the value, settings that cannot be
meant: an `elementSize` of 0 or less and other finite element settings out of
range, a Monte Carlo analysis with a minimum above the maximum or fewer than
1 sample, and a negative `minFailureDist`.

### Threads, progress and cancelling

Analyses run without holding the GIL. `threads` sets how many threads
evaluate the trial surfaces (default every core; `threads=1` this thread
only); the result is the same for any number. `progress` is called with an
event dict (`{"kind": "search", "done": 600, ...}`) and may return `False`
to cancel, which raises `cslope.AnalysisCancelled`. Ctrl+C stops an analysis
with `KeyboardInterrupt`, and a `cslope.CancelToken` passed as `cancel=` can
stop it from another thread.

### Errors

Invalid input raises `ValueError` (or `TypeError`); other engine errors,
such as a model where no valid slip surface is found, raise
`cslope.EngineError` (a `RuntimeError`).

### Finite element arrays

The mesh and field arrays of `fem_summary` and `Slope.fem` are
`array.array` by default, numpy arrays with `arrays="numpy"`, or lists with
`arrays="list"`.

### Command line

```
cslope analyze slope.json [--json] [--threads N]           # (or analyse)
cslope analyze site.cslp [--model NAME | --all] [--write] [--json] [--threads N]
cslope validate slope.json
cslope export site.cslp [--model NAME | --all] [-o PATH]
cslope plot site.cslp [--model NAME] [-o PATH] [--format pdf|png] [--no-summary] [--dpi N]
cslope schema [name]
cslope info
```

`python -m cslope ...` runs the same command.

`cslope analyze site.cslp` analyzes models of a project file as the app
runs them (the active model by default); with `--write` it saves the results
to the project, each with the hash of its model's input, so the app shows
them as current. `cslope plot` draws a model's sheet as the app exports it (running the model first if it has no result). `cslope export` writes a model of a project file saved by
the cSlope app as an analysis document, as the app runs it. A project saved
by an earlier version of the app is refused: open it in the app and save it.

## Examples

`cslope.examples` has a few made-up demo models: `simple_slope`,
`slope_with_water_table`, `clay_crust_with_load` and `two_layer_cut_left`.

## License

MIT.
