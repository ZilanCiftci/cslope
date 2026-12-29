"""The API of the binding: results of the demo models, threads, progress,
cancellation, errors, the Slope class and the finite element arrays.

Needs only the installed package (no fixtures, no cargo): the wheels
workflow runs it on every wheel as its smoke test.
"""

from __future__ import annotations

import _thread
import array
import math
import signal
import subprocess
import sys
import threading
import time

import pytest

import cslope
from cslope import examples

# The demo models' factors of safety (Linux x86_64, glibc). Another libm
# may change the last bits, so they are compared within the tolerance
# policy's 1e-6 (PORTING.md). The two with a material boundary drawn 5 cm
# past the outline moved with #93 (PR #95): such an end now crosses the
# outline where the line does, instead of being snapped to the nearest
# point of the sloping face (clay_crust_with_load 1.303919 -> 1.304217 and
# 1.303936 -> 1.304235, two_layer_cut_left 1.833078 -> 1.832632 and
# 1.804630 -> 1.804133). All moved with the search's first pass of 11 radii
# and its points along the ground (#157, #158, #160): simple_slope
# 1.6225110637 -> 1.6225196348 and 1.6207131564 -> 1.6207316946,
# slope_with_water_table 1.3666772358 -> 1.3664432306 and 1.3679936078 ->
# 1.3678957074, clay_crust_with_load 1.3054681398 -> 1.3050692258 and
# 1.3054732951 -> 1.3051437702, two_layer_cut_left 1.8334297281 ->
# 1.8348331872 and 1.8033185045 -> 1.8045533886.
EXPECTED = {
    ("simple_slope", "Bishop"): 1.6225196347861301,
    ("simple_slope", "Morgenstern-Price"): 1.620731694586578,
    ("slope_with_water_table", "Bishop"): 1.3664432306045216,
    ("slope_with_water_table", "Morgenstern-Price"): 1.3678957073878955,
    ("clay_crust_with_load", "Bishop"): 1.3050692258021,
    ("clay_crust_with_load", "Morgenstern-Price"): 1.3051437702448394,
    ("two_layer_cut_left", "Bishop"): 1.8348331871688992,
    ("two_layer_cut_left", "Morgenstern-Price"): 1.8045533886444847,
}

# The engine's own defaults where the public ones (D-23, analyse without
# options) differ: the values above were computed with them.
ENGINE_DEFAULTS = {"slices": 25, "compositeSurfaces": False}

# A longer search (more batches) for the progress and cancellation tests.
LONG = {"method": "Morgenstern-Price", "iterations": 3000, "refinedIterations": 3000, "slices": 60}


def strip(r):
    r = dict(r)
    r.pop("elapsedMs", None)
    return r


def test_version():
    assert cslope.__version__.count(".") == 2
    assert cslope.ENGINE_BUILD.startswith(cslope.__version__ + "+")


@pytest.mark.parametrize("name,method", sorted(EXPECTED))
def test_examples(name, method):
    r = cslope.analyse(getattr(examples, name)(), {"method": method, **ENGINE_DEFAULTS})
    assert r["method"] == method
    assert math.isclose(r["minFOS"], EXPECTED[(name, method)], rel_tol=1e-6, abs_tol=0)
    assert r["criticalSurface"]["fos"] == r["minFOS"]
    assert r["criticalSlices"] and r["allSurfaces"]
    # The examples' warnings, exactly. The loaded clay crust's
    # critical circle has a steepest slice with N' < 0, reported as
    # negative-effective-normal and steep-entry-tension: while the steep ends
    # of a circle were cut into narrower slices (until 2026-11-11) for
    # Bishop, and again since the search's first pass of 11 radii along the
    # ground (#158, #160) found a lower circle with a steeper entry.
    # It and the slope with a water table have a critical circle steeper than
    # the failure angle in soil with friction (steep-drained-end, 2026-12-29).
    warnings = {
        "clay_crust_with_load": ["negative-effective-normal", "steep-entry-tension", "steep-drained-end"],
        "slope_with_water_table": ["steep-drained-end"],
    }.get(name, [])
    assert [w["code"] for w in r["warnings"]] == warnings


def test_left_sliding_model_in_model_coordinates():
    r = cslope.analyse(examples.two_layer_cut_left())
    s = r["criticalSurface"]
    # the crest is on the right: the slip enters there and exits towards the left
    assert s["entryPoint"][0] > s["exitPoint"][0]
    assert all(0 <= p[0] <= 44 for p in (s["entryPoint"], s["exitPoint"]))


def test_both_directions():
    r = cslope.analyse(examples.simple_slope(), {"method": "Bishop"}, both_directions=True)
    assert r["slidingDirection"] == "ltr"
    assert r["otherDirectionMinFOS"] is None or r["otherDirectionMinFOS"] >= r["minFOS"]


def test_parameter_study_is_monotonic():
    fs = [cslope.analyse(examples.simple_slope(friction_angle=phi), {"method": "Bishop"})["minFOS"] for phi in (20, 25, 30, 35)]
    assert fs == sorted(fs)


@pytest.mark.parametrize("name", examples.ALL)
def test_threads_give_identical_results(name):
    d = getattr(examples, name)()
    runs = [strip(cslope.analyse(d, {"method": "Morgenstern-Price"}, threads=t)) for t in (1, 2, 3, None)]
    for r in runs[1:]:
        assert r == runs[0]


def test_threads_monte_carlo_identical():
    d = examples.simple_slope()
    variables = [{"material": 0, "field": "frictionAngle", "sd": 3.0}, {"material": 0, "field": "cohesion", "sd": 1.5}]
    ro = {"method": "monte-carlo", "samples": 300, "seed": 7}
    a = cslope.reliability(d, {"method": "Bishop"}, variables, ro, threads=1)
    b = cslope.reliability(d, {"method": "Bishop"}, variables, ro, threads=4)
    assert a == b
    assert a["samples"] and 0 <= a["pf"] <= 1


def test_taylor_reliability():
    d = examples.simple_slope()
    variables = [{"material": 0, "field": "frictionAngle", "sd": 3.0}]
    r = cslope.reliability(d, {"method": "Bishop"}, variables, {"method": "taylor"})
    assert r["method"] == "taylor"
    assert math.isclose(r["fos"], EXPECTED[("simple_slope", "Bishop")], rel_tol=1e-6)
    assert r["sdFOS"] > 0 and len(r["terms"]) == 1


def test_threads_invalid():
    with pytest.raises(ValueError):
        cslope.analyse(examples.simple_slope(), threads=0)


def test_progress_events():
    events = []
    r = cslope.analyse(examples.simple_slope(), LONG, progress=events.append)
    assert events, "no progress reported"
    assert {e["kind"] for e in events} == {"search"}
    assert events[0]["phase"] == "first"
    done = [e["done"] for e in events if e["phase"] == "first"]
    assert done == sorted(done)
    # reporting progress does not change the result
    assert strip(r) == strip(cslope.analyse(examples.simple_slope(), LONG))


def test_progress_false_cancels():
    calls = []

    def progress(e):
        calls.append(e)
        return False

    with pytest.raises(cslope.AnalysisCancelled):
        cslope.analyse(examples.simple_slope(), LONG, progress=progress)
    assert len(calls) == 1
    assert issubclass(cslope.AnalysisCancelled, cslope.EngineError)
    assert issubclass(cslope.EngineError, RuntimeError)


def test_progress_none_or_true_continues():
    r = cslope.analyse(examples.simple_slope(), {"method": "Bishop", **ENGINE_DEFAULTS}, progress=lambda e: True)
    assert math.isclose(r["minFOS"], EXPECTED[("simple_slope", "Bishop")], rel_tol=1e-6)


def test_progress_exception_is_raised():
    class Stop(Exception):
        pass

    def progress(e):
        raise Stop("from the callback")

    with pytest.raises(Stop, match="from the callback"):
        cslope.analyse(examples.simple_slope(), LONG, progress=progress)


def test_keyboard_interrupt():
    seen = []

    def progress(e):
        seen.append(e)
        if len(seen) == 1:
            _thread.interrupt_main()  # as Ctrl+C: seen at the next event

    with pytest.raises(KeyboardInterrupt):
        cslope.analyse(examples.simple_slope(), LONG, progress=progress)
    assert len(seen) == 1


def test_cancel_token_from_another_thread():
    token = cslope.CancelToken()
    started = threading.Event()
    outcome = {}

    def work():
        try:
            outcome["result"] = cslope.analyse(examples.simple_slope(), LONG, cancel=token, progress=lambda e: started.set())
        except BaseException as e:  # noqa: BLE001 - the test inspects it
            outcome["error"] = e

    t = threading.Thread(target=work)
    t.start()
    # the analysis runs without the GIL: this thread keeps running
    assert started.wait(30)
    token.cancel()
    t.join(60)
    assert token.cancelled
    assert isinstance(outcome.get("error"), cslope.AnalysisCancelled), outcome


def test_errors_map():
    d = examples.simple_slope()
    # an invalid model -> EngineError, with the engine's message
    d["materials"][0]["model"]["unitWeight"] = 600
    with pytest.raises(cslope.EngineError, match='Material "Soil" has invalid model'):
        cslope.analyse(d)
    # RangeError of the engine -> ValueError
    s = cslope.Slope(examples.simple_slope())
    with pytest.raises(ValueError, match="invalid elastic parameters"):
        s.fem({"elementSize": 3, "materialParameters": {"*": {"poissonsRatio": 0.6}}})
    # a circle that misses the slope -> no valid surface -> EngineError
    d = examples.simple_slope()
    d["customSearchPlanes"] = [{"cx": 200.0, "cy": 200.0, "radius": 1.0}]
    d["customPlanesOnly"] = True
    with pytest.raises(cslope.EngineError):
        cslope.analyse(d)
    # input of the wrong shape -> ValueError
    with pytest.raises(ValueError, match="slope definition"):
        cslope.analyse({"coordinates": "not a list", "materials": []})
    with pytest.raises(ValueError, match="analysis options"):
        cslope.analyse(examples.simple_slope(), "Bishop")


def test_engine_option_error_message():
    with pytest.raises(cslope.EngineError, match="slices"):
        cslope.analyse(examples.simple_slope(), {"slices": float("nan")})


def test_f3d_is_limited_to_1_25_times_the_critical_f2d_unless_turned_off():
    clay = {
        "orientation": "ltr",
        "coordinates": [[0, -12], [0, 0], [6, 0], [14, -4], [20, -4], [20, -12]],
        "materials": [{"name": "clay", "model": {"kind": "undrained", "unitWeight": 18, "undrainedShearStrength": 15}}],
        "regionAssignments": [{"point": [10, -8], "materialName": "clay"}],
    }

    def run(**settings):
        sgi3d = {"enabled": True, "length": 5, "excludeMaterials": [], **settings}
        return cslope.analyse(clay, {"method": "Bishop", "iterations": 300, "refinedIterations": 0, "sgi3d": sgi3d})["sgi3d"]

    off = run(capF3D=False)
    assert off["capped"] is False and off["factorOfSafety"] == off["f3dUncapped"] > 1.25 * off["f2dCritical"]
    # settings from before the option are limited too
    for on in (run(), run(capF3D=True)):
        assert on["capped"] is True and on["factorOfSafety"] == 1.25 * on["f2dCritical"]
        assert on["f3dUncapped"] == off["f3dUncapped"] and on["critical"] == off["critical"]
        assert on["warnings"][0].startswith("F3D was limited to 1.25 × the critical F2D: ")


def test_validate_material_model():
    assert cslope.validate_material_model({"kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 5, "frictionAngle": 30}) == []
    errors = cslope.validate_material_model({"kind": "mohr-coulomb", "unitWeight": 19, "cohesion": -5, "frictionAngle": 30})
    assert errors and all(isinstance(e, str) for e in errors)
    assert cslope.validate_material_model({"kind": "no-such-kind"})


def test_to_canonical():
    d = examples.two_layer_cut_left()
    c = cslope.to_canonical(d)
    assert c["orientation"] == "rtl"
    # mirrored about the middle of the model: x' = 44 - x
    assert sorted(x for x, _ in c["coordinates"]) == sorted(44 - x for x, _ in d["coordinates"])
    ltr = cslope.to_canonical(examples.simple_slope())
    # (points come back as tuples, as TypeScript's [x, y] tuple types)
    assert [list(p) for p in ltr["coordinates"]] == examples.simple_slope()["coordinates"]


def test_slope_class():
    s = cslope.Slope(examples.simple_slope())
    assert repr(s) == "Slope(not analysed)"
    with pytest.raises(cslope.EngineError):
        s.result()
    s.update_analysis_options({"method": "Bishop"})
    s.update_analysis_options({"slices": 50})
    assert s.analysis_options["method"] == "Bishop" and s.analysis_options["slices"] == 50
    fos = s.analyse(threads=2)
    assert fos == s.min_fos
    assert s.search[0]["fos"] == fos
    assert len(s.search) >= len(cslope.analyse(examples.simple_slope(), s.analysis_options)["allSurfaces"])
    r = s.result()
    assert r == {**cslope.analyse(examples.simple_slope(), s.analysis_options), "elapsedMs": r["elapsedMs"]}
    assert s.orientation == "ltr"
    # (an unknown method is TypeScript's error, with its message)
    with pytest.raises(cslope.EngineError, match="Method must be one of"):
        s.update_analysis_options({"method": 3})


@pytest.mark.parametrize("threads", [1, 2])
@pytest.mark.parametrize("model, method", list(EXPECTED))
def test_slope_result_is_that_of_analyse(model, method, threads):
    """A slope keeps the slices of its critical surface only: its result is
    that of ``analyse``, slices included, each time it is asked for, and
    ``search`` has every surface."""
    definition = getattr(examples, model)()
    options = {"method": method, **ENGINE_DEFAULTS}
    expected = cslope.analyse(definition, options)
    del expected["elapsedMs"]
    s = cslope.Slope(definition)
    s.update_analysis_options(options)
    assert s.analyse(threads=threads) == s.min_fos == expected["minFOS"]
    for _ in range(2):
        r = s.result()
        del r["elapsedMs"]
        assert r == expected
    assert len(r["criticalSlices"]) > 1
    assert [p["fos"] for p in s.search if p["fos"] is not None] == [p["fos"] for p in expected["allSurfaces"]]


def test_fem_summary_arrays():
    settings = {
        "enabled": True,
        "flowRule": "associated",
        "youngsModulus": 1e5,
        "poissonsRatio": 0.3,
        "dilationAngle": 0,
        "elementSize": 3,
        "tensionCutoff": False,
        "refinementLevels": 0,
    }
    trials = []
    s = cslope.fem_summary(examples.simple_slope(), settings, progress=trials.append)
    # (the stages, femStage, come between the trials since a720fdc1)
    assert any(t["kind"] == "femTrial" for t in trials)
    assert all(t["kind"] in ("femTrial", "femStage") for t in trials)
    lem = EXPECTED[("simple_slope", "Bishop")]
    assert abs(s["factorOfSafety"] - lem) < 0.15 * lem
    assert isinstance(s["x"], array.array) and s["x"].typecode == "d"
    assert isinstance(s["triangles"], array.array) and len(s["triangles"]) % 3 == 0
    assert len(s["displacement"]) == 2 * len(s["x"])
    lists = cslope.fem_summary(examples.simple_slope(), settings, arrays="list")
    assert lists["x"] == s["x"].tolist() and lists["factorOfSafety"] == s["factorOfSafety"]
    with pytest.raises(ValueError):
        cslope.fem_summary(examples.simple_slope(), settings, arrays="tuple")


def test_fem_numpy():
    np = pytest.importorskip("numpy")
    settings = {"enabled": True, "flowRule": "associated", "youngsModulus": 1e5, "poissonsRatio": 0.3,
                "dilationAngle": 0, "elementSize": 3, "tensionCutoff": False, "refinementLevels": 0}
    s = cslope.fem_summary(examples.simple_slope(), settings, arrays="numpy")
    assert s["x"].dtype == np.float64 and s["triangles"].dtype == np.int64


def test_slope_fem():
    s = cslope.Slope(examples.simple_slope())
    r = s.fem({"elementSize": 3, "flowRule": "associated", "fTolerance": 0.02})
    assert r["factorOfSafety"] > 1
    assert isinstance(r["mesh"]["x"], array.array)
    assert len(r["mesh"]["triangles"]) == 3 * len(r["plasticShearStrain"])


# ── Ctrl-C during the division into regions (issue #277) ──

# A model whose division into regions takes about a minute: the simple
# slope with 800 boundaries from its left side to its right side, the left
# ends rising and the right ends falling, so that every two cross. Then one
# of `cslope.validate`, `cslope.analyse` and `cslope.Slope` on it, and the
# same on the simple slope afterwards.
CROSSING = """
import sys, time
import cslope
from cslope import examples

n = 800
d = examples.simple_slope()
d["materialBoundaries"] = [
    {"coordinates": [[0.0, 15.0 * t], [50.0, 5.0 * (1.0 - t * t)]]} for t in ((i + 1) / (n + 1) for i in range(n))
]
call = {"validate": cslope.validate, "analyse": cslope.analyse, "slope": cslope.Slope}[sys.argv[1]]
print("dividing", flush=True)
start = time.monotonic()
try:
    call(d)
    print("divided")
except KeyboardInterrupt:
    print("interrupted after {:.1f} s".format(time.monotonic() - start))
except Exception as e:
    print("failed after {:.1f} s: {!r}".format(time.monotonic() - start, e))
again = call(examples.simple_slope())
print("whole" if again == [] or sys.argv[1] == "slope" or again["minFOS"] > 1 else "not whole")
"""


@pytest.mark.skipif(sys.platform == "win32", reason="no SIGINT can be sent to another process on Windows")
@pytest.mark.parametrize("call", ["validate", "analyse", "slope"])
def test_ctrl_c_stops_the_division_into_regions(call):
    """SIGINT while a model of 800 mutually crossing boundaries is divided
    into regions (about a minute) raises KeyboardInterrupt promptly, from the
    validation, from the analysis (which divides with the GIL released) and
    from building a Slope; the next call on the thread is whole."""
    child = subprocess.Popen([sys.executable, "-c", CROSSING, call], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        assert child.stdout is not None
        assert child.stdout.readline().strip() == "dividing"
        time.sleep(1)
        sent = time.monotonic()
        child.send_signal(signal.SIGINT)
        out, err = child.communicate(timeout=60)
    finally:
        child.kill()
    assert time.monotonic() - sent < 10
    assert child.returncode == 0, err
    lines = out.split("\n")
    assert lines[0].startswith("interrupted after "), (out, err)
    assert float(lines[0].split()[2]) < 10
    assert lines[1] == "whole"
