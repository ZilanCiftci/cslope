"""A coordinate that is not a finite number stops every analysis (issue #285).

``cslope.analyse``, ``fem_summary``, ``reliability`` and ``Slope`` took a
definition dict as it was: with a NaN or an infinity in a coordinate they
computed all the same, and could give a factor of safety for another model
(verification problem V105b with a NaN x in a head line: 0.800 for 1.004).
Now the engine refuses the value before anything is computed, with the
path ``cslope.validate`` gives it.

The verification definitions (packages/engine-rs/golden/verification.json)
get NaN, +inf and -inf in each kind of coordinate they have.
"""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path

import pytest

import cslope
from cslope import examples

GOLDEN = Path(__file__).resolve().parents[3] / "golden" / "verification.json"
needs_golden = pytest.mark.skipif(not GOLDEN.is_file(), reason="the golden verification file is not in this checkout")

FEM = {"enabled": True, "flowRule": "associated", "youngsModulus": 1e5, "poissonsRatio": 0.3,
       "dilationAngle": 0, "elementSize": 3, "tensionCutoff": False, "refinementLevels": 0}
VARIABLES = [{"material": 0, "field": "unitWeight", "sd": 1.0}]

# How each function takes a definition.
CALLS = {
    "analyse": lambda d: cslope.analyse(d),
    "fem_summary": lambda d: cslope.fem_summary(d, FEM),
    "reliability": lambda d: cslope.reliability(d, {}, VARIABLES, {"method": "taylor"}),
    "Slope": lambda d: cslope.Slope(d),
}

BAD = {"NaN": math.nan, "Infinity": math.inf, "-Infinity": -math.inf}


def definitions():
    cases = json.loads(GOLDEN.read_text(encoding="utf-8"))["cases"]
    return [(c["id"].split(" ")[0], c["definition"]) for c in cases]


def targets(d, prefix=""):
    """(the container, its key, the path) of one number of each kind of coordinate in ``d``."""
    out = []

    def points(owner, key, path):
        pts = owner.get(key) if isinstance(owner, dict) else None
        if isinstance(pts, list) and pts and isinstance(pts[0], list):
            i = (len(pts) - 1) // 2
            for k in (0, 1):
                out.append((pts[i], k, f"{path}/{i}/{k}"))

    def fields(key, names):
        items = d.get(key) or []
        if items:
            i = len(items) - 1
            for name in names:
                if isinstance(items[i].get(name), (int, float)):
                    out.append((items[i], name, f"{prefix}/{key}/{i}/{name}"))

    points(d, "coordinates", f"{prefix}/coordinates")
    for key, inner in (("materialBoundaries", "coordinates"), ("waterTables", "coordinates"), ("customSurfaces", "points")):
        items = d.get(key) or []
        if items:
            points(items[-1], inner, f"{prefix}/{key}/{len(items) - 1}/{inner}")
    assignments = d.get("regionAssignments") or []
    if assignments:
        for k in (0, 1):
            out.append((assignments[-1]["point"], k, f"{prefix}/regionAssignments/{len(assignments) - 1}/point/{k}"))
    water = d.get("waterTable") or {}
    if isinstance(water.get("value"), (int, float)):
        out.append((water, "value", f"{prefix}/waterTable/value"))
    points(water, "value", f"{prefix}/waterTable/value")
    net = d.get("waternet") or {}
    for key in ("headLines", "referenceLines"):
        lines = net.get(key) or []
        if lines:
            points(lines[-1], "points", f"{prefix}/waternet/{key}/{len(lines) - 1}/points")
    fields("udls", ("magnitude", "x1", "x2"))
    fields("lineLoads", ("magnitude", "x"))
    fields("reinforcements", ("x1", "y1", "x2", "y2"))
    fields("piles", ("x1", "y1", "x2", "y2"))
    for name in ("entryLeftX", "entryRightX", "exitLeftX", "exitRightX"):
        if name in (d.get("analysisLimits") or {}):
            out.append((d["analysisLimits"], name, f"{prefix}/analysisLimits/{name}"))
    if isinstance(d.get("earlierStage"), dict) and not prefix:
        out.extend(targets(d["earlierStage"], "/earlierStage"))
    return out


@needs_golden
def test_issue_285_a_nan_in_a_head_line_gave_another_factor():
    d = next(d for i, d in definitions() if i.startswith("V105b"))
    errors = lambda v: [i["path"] for i in cslope.validate(v) if i["severity"] == "error"]
    assert errors(d) == []
    bad = copy.deepcopy(d)
    bad["waternet"]["headLines"][0]["points"][2][0] = math.nan
    path = "/waternet/headLines/0/points/2/0"
    assert set(errors(bad)) == {path}
    message = f"The value at {path} is NaN: it must be a finite number."
    for name, call in CALLS.items():
        with pytest.raises(cslope.EngineError) as e:
            call(bad)
        assert str(e.value) == message, name
    # as it is, it still runs
    assert math.isclose(cslope.analyse(d)["minFOS"], 1.0041, abs_tol=5e-4)


@needs_golden
@pytest.mark.parametrize("name", list(CALLS))
def test_every_kind_of_coordinate_is_refused_with_its_path(name):
    call = CALLS[name]
    kinds = set()
    for case, d in definitions():
        for n in range(len(targets(d))):
            for word, value in BAD.items():
                bad = copy.deepcopy(d)
                owner, key, path = targets(bad)[n]
                owner[key] = value
                with pytest.raises(cslope.EngineError) as e:
                    call(bad)
                assert str(e.value) == f"The value at {path} is {word}: it must be a finite number.", (case, path)
                kinds.add("/".join(p for p in path.split("/") if not p.isdigit()))
    # every kind the verification problems have was tried
    for kind in ("/coordinates", "/materialBoundaries/coordinates", "/regionAssignments/point", "/waterTable/value",
                 "/waterTables/coordinates", "/waternet/headLines/points", "/waternet/referenceLines/points",
                 "/udls/x1", "/udls/magnitude", "/lineLoads/x", "/reinforcements/x1", "/piles/y2",
                 "/analysisLimits/entryLeftX", "/customSurfaces/points", "/earlierStage/coordinates"):
        assert kind in kinds, kind


@needs_golden
def test_validate_names_the_same_path():
    for case, d in definitions()[::6]:
        for n in range(len(targets(d))):
            bad = copy.deepcopy(d)
            owner, key, path = targets(bad)[n]
            owner[key] = math.nan
            assert path in [i["path"] for i in cslope.validate(bad)], (case, path)


def test_the_kinds_the_verification_problems_lack():
    base = examples.simple_slope()
    xs = [p[0] for p in base["coordinates"]]
    lo, hi = min(xs), max(xs)
    for key, value, at, path in (
        ("waterTable", {"mode": "height", "value": 2.0}, ("value",), "/waterTable/value"),
        ("rapidDrawdown", {"waterBefore": [[lo, 5.0], [hi, 4.0]]}, ("waterBefore", 1, 1), "/rapidDrawdown/waterBefore/1/1"),
        ("blockSearchObjects", [{"points": [[lo + 5, 1.0], [lo + 8, 1.0]]}, {"points": [[hi - 8, 1.0], [hi - 5, 1.0]]}],
         (1, "points", 0, 0), "/blockSearchObjects/1/points/0/0"),
        ("customSurfaces", [{"points": [[lo + 4, 9.0], [hi - 4, 1.0]], "axis": [20.0, 30.0]}], (0, "axis", 1), "/customSurfaces/0/axis/1"),
    ):
        for word, bad_value in BAD.items():
            d = examples.simple_slope()
            d[key] = copy.deepcopy(value)
            owner = d[key]
            for step in at[:-1]:
                owner = owner[step]
            owner[at[-1]] = bad_value
            for name, call in CALLS.items():
                with pytest.raises(cslope.EngineError) as e:
                    call(d)
                assert str(e.value) == f"The value at {path} is {word}: it must be a finite number.", (name, path)


def test_an_analysis_document_names_the_value_from_its_root():
    d = examples.simple_slope()
    d["coordinates"][1][0] = math.inf
    doc = {"format": "cslope-analysis", "formatVersion": 1, "definition": d, "options": {}}
    path = "/definition/coordinates/1/0"
    assert path in [i["path"] for i in cslope.validate(doc)]
    with pytest.raises(cslope.EngineError) as e:
        cslope.analyse(doc)
    assert str(e.value) == f"The value at {path} is Infinity: it must be a finite number."


def test_a_line_load_angle_and_y_that_are_not_finite_read_as_left_out():
    d = examples.simple_slope()
    x = sum(p[0] for p in d["coordinates"]) / len(d["coordinates"])
    d["lineLoads"] = [{"magnitude": 10.0, "x": x}]
    plain = cslope.analyse(d, {"method": "Bishop"})["minFOS"]
    d["lineLoads"] = [{"magnitude": 10.0, "x": x, "angle": math.nan, "y": math.inf}]
    assert cslope.analyse(d, {"method": "Bishop"})["minFOS"] == plain
