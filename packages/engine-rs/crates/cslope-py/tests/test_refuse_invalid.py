"""What ``cslope.validate`` calls an error is refused at every entrance that
analyses, naming the field (decided 2026-12-26): a misspelt water table mode
ran without the water, F 1.70 instead of 1.38. A warning stops nothing."""

import copy
import json

import pytest

import cslope
from cslope import examples

QUICK = {"method": "Bishop", "iterations": 500, "refinedIterations": 0}
FEM = {
    "enabled": True,
    "flowRule": "davis-b",
    "youngsModulus": 1e5,
    "poissonsRatio": 0.3,
    "dilationAngle": 0,
    "tensionCutoff": True,
    "refinementLevels": 0,
    "elementSize": 5,
}
VARIABLES = [{"material": 0, "field": "cohesion", "sd": 1}]


def wet(mode="custom"):
    d = examples.simple_slope()
    d["waterTable"] = {"mode": mode, "value": [[0, 10], [50, 5]]}
    return d


def document(definition, options=None):
    return {"format": "cslope-analysis", "formatVersion": 1, "definition": definition, "options": options or {}}


ENTRANCES = {
    "analyse": lambda d: cslope.analyse(d, QUICK),
    "analyze": lambda d: cslope.analyze(d, QUICK),
    "Slope": lambda d: cslope.Slope(d),
    "fem_summary": lambda d: cslope.fem_summary(d, FEM),
    "reliability": lambda d: cslope.reliability(d, QUICK, VARIABLES, {"method": "taylor"}),
}


@pytest.mark.parametrize("entrance", list(ENTRANCES))
def test_a_misspelt_water_table_mode_is_refused(entrance):
    run = ENTRANCES[entrance]
    run(wet())  # (as meant, it runs)
    with pytest.raises(cslope.InvalidDefinition, match="/waterTable/mode") as e:
        run(wet("Custom"))
    assert isinstance(e.value, ValueError)
    assert {(i["path"], i["severity"]) for i in e.value.issues} == {("/waterTable/mode", "error")}


def test_the_water_was_what_was_lost():
    f = {m: cslope.analyse(d, QUICK)["minFOS"] for m, d in [("wet", wet()), ("dry", examples.simple_slope())]}
    assert f["wet"] == pytest.approx(1.3817, abs=5e-4)
    assert f["dry"] == pytest.approx(1.7029, abs=5e-4)


def test_a_document_is_refused_with_its_paths():
    with pytest.raises(cslope.InvalidDefinition, match="/definition/waterTable/mode"):
        cslope.analyse(document(wet("Custom"), QUICK))
    with pytest.raises(cslope.InvalidDefinition, match="/options/tensionCrackDept"):
        cslope.analyse(document(wet(), {"tensionCrackDept": 2}))


def mutations():
    def cut(change):
        d = examples.two_layer_cut_left()
        change(d)
        return d

    return {
        "/materialBoundaries/0/coordinates": cut(lambda d: d["materialBoundaries"][0].update(coordinates=[])),
        "/regionAssignments/2": cut(lambda d: d["regionAssignments"].append(d["regionAssignments"][0])),
        "/udl": cut(lambda d: d.update(udl=[])),
        "/materials/0/model/cohesion": cut(lambda d: d["materials"][0]["model"].update(cohesion=True)),
    }


@pytest.mark.parametrize("path", list(mutations()))
def test_other_errors_name_the_field(path):
    d = mutations()[path]
    errors = [i for i in cslope.validate(d) if i["severity"] == "error"]
    assert path in [i["path"] for i in errors]
    with pytest.raises((cslope.InvalidDefinition, cslope.EngineError)) as e:
        cslope.analyse(d, QUICK)
    if isinstance(e.value, cslope.InvalidDefinition):
        assert e.value.issues == errors


@pytest.mark.parametrize("entrance", ["analyse", "reliability", "update_analysis_options"])
def test_a_misspelt_option_is_refused(entrance):
    o = dict(QUICK, tensionCrackDept=2)
    with pytest.raises(cslope.InvalidDefinition, match="/options/tensionCrackDept"):
        if entrance == "analyse":
            cslope.analyse(examples.simple_slope(), o)
        elif entrance == "reliability":
            cslope.reliability(examples.simple_slope(), o, VARIABLES, {"method": "taylor"})
        else:
            cslope.Slope(examples.simple_slope()).update_analysis_options(o)


def test_a_misspelt_finite_element_setting_is_refused():
    with pytest.raises(cslope.InvalidDefinition, match="/settings/elementsize"):
        cslope.fem_summary(examples.simple_slope(), dict(FEM, elementsize=2))


def test_warnings_stop_nothing():
    d = wet()  # no unitWeightSat below the water: a warning
    d["udls"] = [{"magnitude": -10, "x1": 2, "x2": 10}]  # and a negative load
    assert {i["severity"] for i in cslope.validate(d)} == {"warning"}
    for run in ENTRANCES.values():
        run(copy.deepcopy(d))


def test_counts_outside_their_range_still_run():
    # (clamped as before, decided 2026-12-26)
    r = cslope.analyse(examples.simple_slope(), dict(QUICK, slices=5))
    assert r["minFOS"] == cslope.analyse(examples.simple_slope(), dict(QUICK, slices=10))["minFOS"]


def test_a_region_without_a_material_still_takes_the_first():
    # what model_to_definition gives for such a project file runs as in the app
    d = examples.two_layer_cut_left()
    d["regionAssignments"].pop()
    assert "unassigned-region" in {i["code"] for i in cslope.validate(d) if i["severity"] == "error"}
    assert cslope.analyse(d, QUICK)["minFOS"] > 0


def test_the_engines_own_refusals_keep_their_exception():
    d = examples.simple_slope()
    d["materials"][0]["model"]["frictionAngle"] = 95
    with pytest.raises(cslope.EngineError, match='Material "Soil" has invalid model'):
        cslope.analyse(d)


def test_the_command_refuses(tmp_path, capsys):
    from cslope.cli import main

    p = tmp_path / "wet.json"
    p.write_text(json.dumps(document(wet("Custom"), QUICK)), encoding="utf-8")
    assert main(["analyze", str(p)]) == 2
    assert "/definition/waterTable/mode" in capsys.readouterr().err


def test_the_excluded_materials_of_the_end_faces_are_a_list():
    with pytest.raises(cslope.InvalidDefinition, match="excludeMaterials: Expected a list"):
        cslope.analyse(examples.simple_slope(), {**QUICK, "sgi3d": {"enabled": True, "length": 10, "excludeMaterials": "Clay"}})


def test_a_count_that_is_not_whole_runs_as_before():
    d = examples.simple_slope()
    o = {**QUICK, "slices": 30.4}
    whole = cslope.analyse(d, {**QUICK, "slices": 30})
    for r in (cslope.analyse(d, o), cslope.analyse(document(d, o))):
        assert r["minFOS"] == whole["minFOS"]
        assert [w["message"] for w in r["warnings"] if w["code"] == "option-clamped"] == [
            "Slices: 30.4 is not a whole number; 30 is used instead."
        ]
    for more in ({"iterations": 1000.5}, {"maxIterations": 15.5}, {"refinedIterations": 10.5}):
        r = cslope.analyse(d, {**QUICK, **more})
        assert not [w for w in r["warnings"] if w["code"] == "option-clamped"]
    s = cslope.Slope(d)
    s.update_analysis_options({"slices": 30.4, "maxIterations": 15.5})
    # (what is not a number is still refused)
    with pytest.raises(cslope.EngineError, match="slices must be a finite number"):
        cslope.analyse(d, {**QUICK, "slices": True})


def test_refused_options_leave_nothing_behind():
    s = cslope.Slope(examples.simple_slope())
    s.update_analysis_options(QUICK)
    for bad in ({"slices": 5, "minSlipDepth": -1}, {"maxIterations": 5000, "tolerance": 1e-9}):
        with pytest.raises(cslope.EngineError):
            s.update_analysis_options(bad)
    assert s.analysis_options == {k: v for k, v in QUICK.items()}
    s.analyse()
    assert not [w for w in s.result()["warnings"] if w["code"] in ("option-clamped", "unusual-input")]


@pytest.mark.parametrize(
    ("more", "text"),
    [
        ({"initialStress": "k0", "k0": 1e4}, "K0"),
        ({"adaptive": {"levels": 4}}, "adaptive.levels"),
        ({"materialParameters": {"*": {"poissonsRatio": 0.499}}}, "at most 0.495, not 0.499"),
    ],
)
def test_the_limits_of_slope_fem(more, text):
    with pytest.raises(ValueError, match=text):
        cslope.Slope(examples.simple_slope()).fem({"elementSize": 5, **more})


def test_a_boundary_with_a_material_name_only_is_refused():
    d = examples.simple_slope()
    d["materialBoundaries"] = [{"coordinates": [[0, 3], [50, 3]], "materialName": d["materials"][0]["name"]}]
    with pytest.raises(cslope.InvalidDefinition) as e:
        cslope.analyse(d, QUICK)
    assert "legacy-region-assignment" in {i["code"] for i in e.value.issues}
    del d["materialBoundaries"][0]["materialName"]
    d["regionAssignments"] = [{"point": [1, y], "materialName": d["materials"][0]["name"]} for y in (1, 5)]
    assert cslope.analyse(d, QUICK)["minFOS"] > 0
