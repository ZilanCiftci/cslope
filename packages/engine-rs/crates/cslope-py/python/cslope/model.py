"""A model of a project, as objects: build it, change it, run it.

A ``Model`` is one model of a ``.cslp`` project, the app's model
(``model.json``) underneath, with the builder's names (``cslope.build``)
and the app's labels: Exterior, Interior boundaries, Materials, Assign,
Piezometric lines, Distributed loads, Line loads, Reinforcement, Search
limits, Custom surfaces, Options. Units: m, kPa, kN/m (line loads,
reinforcement), kN/m³ and degrees; points are ``(x, y)`` with x to the
right and y up, in the model's own direction (``orientation`` "ltr": the
slope slides to the right, "rtl": to the left).

::

    import cslope
    m = cslope.Model("Section A")
    m.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
    clay = m.add_material("Clay", c=5, phi=30, gamma=19, gamma_sat=20)
    m.search_limits(entry=(5, 15), exit=(35, 45))
    r = m.analyse()
    print(r.fos, r.fos_label)
    clay.c = 8                         # the result is now out of date
    print(m.result_is_current)         # False

Each call checks what it can at once (a number is a number, a point lies
in the model, a material is known), and after each change the model is read
as the app reads it when it opens the project, so what the model holds is
what the app will show; a value the app would not keep is refused.
``model.data`` is the model's dict itself (the app's JSON shape), for what
has no method here (the title block, a waternet, an earlier stage, rapid
drawdown, parameters); ``model.definition`` is the analysis document the
model runs as (the engine's JSON, the agents' path).
"""

from __future__ import annotations

import copy
import json
import os
import re
import warnings
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple, Union, cast

from . import _native  # type: ignore[attr-defined]
from .build import (
    _ALL_OPTION_FIELDS,
    _OPTION_KEYS,
    InputWarning,
    InvalidDefinition,
    Options,
    _distance_to_segment,
    _inside,
    _material_model,
    _non_negative,
    _number,
    _phi,
    _point,
    _points,
    _positive,
    _range,
    _ON_EDGE,
    dumps,
    split_document,
)
from .result import Result

__all__ = [
    "Model",
    "Material",
    "InteriorBoundary",
    "PiezometricLine",
    "DistributedLoad",
    "LineLoad",
    "Reinforcement",
    "Pile",
    "CustomSurface",
    "BlockSearchObject",
]

Point = Tuple[float, float]
PathLike = Union[str, "os.PathLike[str]"]

# The app's colours for new materials and piezometric lines (store/defaults.ts).
_MATERIAL_COLORS = ("#d4a373", "#a8c686", "#b5838d", "#6d6875", "#e5989b", "#ffb4a2")
_PIEZO_COLORS = ("#3b82f6", "#f59e0b", "#10b981", "#ef4444", "#8b5cf6", "#ec4899")
_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")

# What the app keeps of an option it clamps or drops (normalize.rs), for the message.
_OPTION_RANGES = {
    "slices": "10 to 500",
    "iterations": "500 to 100000",
    "refinedIterations": "0 to 100000",
    "tolerance": "0.001 to 0.1",
    "maxIterations": "at least 1",
    "seismicHorizontal": "more than 0 and at most 1 (0: none)",
    "seismicVertical": "-1 to 1 (0: none)",
    "tensionCrackAngle": "more than 0 and less than 90 (None: none)",
    "maxEntryAngle": "more than 0 and less than 90 (None: no limit)",
    "maxExitAngle": "more than 0 and less than 90 (None: no limit)",
    "tensionCrackWater": "0 to 1",
    "waterUnitWeight": "more than 0 (None: 9.807)",
}


def _color(v: Any) -> str:
    if not isinstance(v, str) or not _COLOR.match(v):
        raise ValueError("A colour is #rrggbb, not {!r}".format(v))
    return v

# A model the app's reader takes, to fill a new model or row with the app's defaults.
_STUB_COORDINATES = [[0.0, 0.0], [10.0, 0.0], [0.0, 10.0]]
_STUB_MATERIAL = {"id": "stub", "name": "stub", "model": {"kind": "mohr-coulomb", "unitWeight": 18, "cohesion": 0, "frictionAngle": 30}}


def _stub(**members: Any) -> Dict[str, Any]:
    return _native.normalize_model(
        dict({"id": "stub", "name": "stub", "coordinates": _STUB_COORDINATES, "materials": [_STUB_MATERIAL]}, **members)
    )


def _filled(key: str, row: Dict[str, Any]) -> Dict[str, Any]:
    """``row`` of the list ``key`` with the app's defaults for what it leaves out."""
    rows = _stub(**{key: [row]})[key]
    if not rows:
        raise ValueError("Not a valid {} entry: {!r}".format(key, row))
    return rows[0]


def _pts(points: Iterable[Point]) -> List[List[float]]:
    return [[float(x), float(y)] for x, y in points]


def _tuples(points: Any) -> List[Point]:
    return [(p[0], p[1]) for p in points or []]


def _expression_error(what: str, expression: Any) -> ValueError:
    return ValueError(
        "{} is set by the expression {!r} (the app's Parameters); change the parameter in the app, "
        "or remove the expression from model.data first.".format(what, expression)
    )


class _Item:
    """A row of one of the model's lists, read and changed in place."""

    _list = ""
    _what = ""

    def __init__(self, model: "Model", row_id: str):
        self._model = model
        self._id = row_id

    def _row(self) -> Dict[str, Any]:
        for r in self._model.data.get(self._list) or []:
            if r.get("id") == self._id:
                return r
        raise LookupError("This {} was removed from the model".format(self._what))

    def _expression(self, key: str) -> Any:
        return ((self._row().get("expressions") or {}).get(key)) or None

    def _set(self, key: str, value: Any, what: str) -> None:
        self._row()
        expr = self._expression(key)
        if expr:
            raise _expression_error("{}'s {}".format(self._what.capitalize(), what), expr)

        def apply(data: Dict[str, Any]) -> None:
            row = next(r for r in data[self._list] if r.get("id") == self._id)
            if value is None:
                row.pop(key, None)
            else:
                row[key] = value

        self._model._change(
            apply, lambda: self._row().get(key) == value, "{} {}".format(self._what, what), value, lambda: self._row().get(key)
        )

    def remove(self) -> None:
        """Remove it from the model."""
        self._row()
        self._model._change(lambda d: d.__setitem__(self._list, [r for r in d[self._list] if r.get("id") != self._id]))

    def __eq__(self, other: object) -> bool:
        return type(other) is type(self) and other._model is self._model and other._id == self._id  # type: ignore[attr-defined]

    def __hash__(self) -> int:
        return hash((id(self._model), self._id))


def _field(
    key: str, what: str, check: Optional[Callable[[Any], Any]] = None, doc: str = "", optional: bool = False
) -> Any:
    """A property over ``row[key]``; None removes an ``optional`` field."""

    def get(self: _Item) -> Any:
        return copy.deepcopy(self._row().get(key))

    def set_(self: _Item, value: Any) -> None:
        if value is None and not optional:
            raise ValueError("{} cannot be None".format(what))
        self._set(key, check(value) if check is not None and value is not None else value, what)

    return property(get, set_, doc=doc)


def _choice(*allowed: str) -> Callable[[Any], str]:
    def check(v: Any) -> str:
        if v not in allowed:
            raise ValueError("must be one of {}, not {!r}".format(", ".join(map(repr, allowed)), v))
        return v

    return check


def _ends(self: _Item) -> Tuple[Point, Point]:
    r = self._row()
    return (r["x1"], r["y1"]), (r["x2"], r["y2"])


def _ends_property(which: int, doc: str) -> Any:
    def get(self: _Item) -> Point:
        return _ends(self)[which]

    def set_(self: _Item, p: Any) -> None:
        self._row()
        x, y = _point(p, "start" if which == 0 else "end")
        n = "1" if which == 0 else "2"

        def apply(data: Dict[str, Any]) -> None:
            row = next(r for r in data[self._list] if r.get("id") == self._id)
            row["x" + n], row["y" + n] = x, y

        self._model._change(apply)

    return property(get, set_, doc=doc)


# ── materials ───────────────────────────────────────────────────────────

# attribute -> key of the material model
_MATERIAL_FIELDS = {
    "gamma": "unitWeight",
    "gamma_sat": "unitWeightSat",
    "c": "cohesion",
    "phi": "frictionAngle",
    "su": "undrainedShearStrength",
}


class Material(_Item):
    """A material (Materials). ``c`` (kPa) and ``phi`` (°) of a drained
    material, ``su`` (kPa) of an undrained one, ``gamma`` and ``gamma_sat``
    (kN/m³) above and below the water; a property the material's model does
    not have reads None and cannot be set. ``model`` is the engine's
    material model dict (any kind: SHANSEP, Hoek-Brown, ...)."""

    _list = "materials"
    _what = "material"

    def __repr__(self) -> str:
        return "Material({!r}, {})".format(self.name, self.kind)

    @property
    def name(self) -> str:
        return str(self._row()["name"])

    @name.setter
    def name(self, value: str) -> None:
        if not isinstance(value, str) or not value.strip():
            raise ValueError("A material needs a name")
        if value != self.name and self._model._material_named(value, required=False) is not None:
            raise ValueError("A material named {!r} exists already".format(value))
        self._set("name", value, "name")

    color = _field("color", "color", _color, doc="The colour (#rrggbb).")
    depth_range = _field("depthRange", "depth range", lambda v: list(_range(v, "depth_range")),
                         doc="(top, bottom) depth range (m) where the material applies, or None.", optional=True)

    @property
    def kind(self) -> str:
        return str(self._row()["model"]["kind"])

    @property
    def model(self) -> Dict[str, Any]:
        return copy.deepcopy(self._row()["model"])

    @model.setter
    def model(self, model: Dict[str, Any]) -> None:
        _check_material_model(model, self.name)
        exprs = self._row().get("modelExpressions") or {}
        if any(exprs.values()):
            raise _expression_error("Material {!r}'s model".format(self.name), next(v for v in exprs.values() if v))
        self._set("model", copy.deepcopy(model), "model")

    def _get(self, attr: str) -> Optional[float]:
        return self._row()["model"].get(_MATERIAL_FIELDS[attr])

    def _put(self, attr: str, value: Any) -> None:
        key = _MATERIAL_FIELDS[attr]
        row = self._row()
        if key not in row["model"] and attr != "gamma_sat":
            raise AttributeError("Material {!r} ({}) has no {}".format(self.name, self.kind, attr))
        expr = (row.get("modelExpressions") or {}).get(key)
        if expr:
            raise _expression_error("Material {!r}'s {}".format(self.name, attr), expr)
        if value is None:
            if attr != "gamma_sat":
                raise ValueError("{} cannot be None".format(attr))
        elif attr == "phi":
            value = _phi(value)
        elif attr == "c":
            value = _non_negative(value, attr)
        else:
            value = _positive(value, attr)
        model = dict(row["model"])
        if value is None:
            model.pop(key, None)
        else:
            model[key] = value
        _check_material_model(model, self.name)
        self._set("model", model, attr)

    @property
    def gamma(self) -> Optional[float]:
        """Unit weight γ (kN/m³)."""
        return self._get("gamma")

    @gamma.setter
    def gamma(self, value: Optional[float]) -> None:
        self._put("gamma", value)

    @property
    def gamma_sat(self) -> Optional[float]:
        """Saturated unit weight γsat (kN/m³), below the water; None: γ."""
        return self._get("gamma_sat")

    @gamma_sat.setter
    def gamma_sat(self, value: Optional[float]) -> None:
        self._put("gamma_sat", value)

    @property
    def c(self) -> Optional[float]:
        """Cohesion c′ (kPa)."""
        return self._get("c")

    @c.setter
    def c(self, value: Optional[float]) -> None:
        self._put("c", value)

    @property
    def phi(self) -> Optional[float]:
        """Friction angle φ′ (°)."""
        return self._get("phi")

    @phi.setter
    def phi(self, value: Optional[float]) -> None:
        self._put("phi", value)

    @property
    def su(self) -> Optional[float]:
        """Undrained shear strength su (kPa)."""
        return self._get("su")

    @su.setter
    def su(self, value: Optional[float]) -> None:
        self._put("su", value)

    def remove(self) -> None:
        """Remove the material, with its region assignments and its piezometric line assignment.
        A model keeps at least one material, as in the app."""
        self._row()
        if len(self._model.data["materials"]) == 1:
            raise ValueError("Material {!r} is the model's only material; a model keeps at least one".format(self.name))
        mid = self._id

        def apply(d: Dict[str, Any]) -> None:
            d["materials"] = [r for r in d["materials"] if r["id"] != mid]
            d["regionMaterials"] = [a for a in d.get("regionMaterials") or [] if a["materialId"] != mid]
            (d.get("piezometricLine") or {}).get("materialAssignment", {}).pop(mid, None)

        self._model._change(apply)


def _check_material_model(model: Any, name: str) -> None:
    if not isinstance(model, dict):
        raise TypeError("A material model is a dict (the engine's MaterialModel), not {!r}".format(model))
    problems = _native.validate_material_model(model)
    if problems:
        raise ValueError("Material {!r}: {}".format(name, "; ".join(problems)))


# ── geometry, water, loads, support, search ─────────────────────────────


class _Points(_Item):
    """A row with ``coordinates``."""

    @property
    def points(self) -> List[Point]:
        return _tuples(self._row()["coordinates"])

    def _expression(self, key: str) -> Any:
        if key == "coordinates":
            exprs = self._row().get("coordinateExpressions") or []
            return next((e.get("x") or e.get("y") for e in exprs if e.get("x") or e.get("y")), None)
        return super()._expression(key)


class InteriorBoundary(_Points):
    """An interior boundary (Interior boundaries): a line between
    materials that runs from the exterior (or another boundary) to the
    exterior (or another boundary)."""

    _list = "materialBoundaries"
    _what = "interior boundary"

    def __repr__(self) -> str:
        return "InteriorBoundary({!r})".format(self.points)

    @_Points.points.setter  # type: ignore[attr-defined]
    def points(self, points: Any) -> None:
        pts = self._model._boundary_points(points, skip=self._id)
        self._set("coordinates", pts, "points")


class PiezometricLine(_Points):
    """A piezometric line (Piezometric lines). The first is the main line,
    for the materials no line is assigned to; ``materials`` are the names of
    those that use this one."""

    _list = "lines"
    _what = "piezometric line"

    def __repr__(self) -> str:
        return "PiezometricLine({!r})".format(self.name)

    def _row(self) -> Dict[str, Any]:
        for r in self._model.data["piezometricLine"]["lines"]:
            if r.get("id") == self._id:
                return r
        raise LookupError("This piezometric line was removed from the model")

    def _set(self, key: str, value: Any, what: str) -> None:
        self._row()
        expr = self._expression(key)
        if expr:
            raise _expression_error("The piezometric line's {}".format(what), expr)

        def apply(data: Dict[str, Any]) -> None:
            row = next(r for r in data["piezometricLine"]["lines"] if r.get("id") == self._id)
            row[key] = value

        self._model._change(
            apply, lambda: self._row().get(key) == value, "piezometric line " + what, value, lambda: self._row().get(key)
        )

    @_Points.points.setter  # type: ignore[attr-defined]
    def points(self, points: Any) -> None:
        self._set("coordinates", self._model._water_points(points), "points")

    name = _field("name", "name", doc="The line's name.")
    color = _field("color", "color", _color, doc="The colour (#rrggbb).")

    @property
    def materials(self) -> List[str]:
        names = {m["id"]: m["name"] for m in self._model.data["materials"]}
        assigned = self._model.data["piezometricLine"].get("materialAssignment") or {}
        return [names[mid] for mid, lid in assigned.items() if lid == self._id and mid in names]

    @materials.setter
    def materials(self, materials: Sequence[Union[str, Material]]) -> None:
        self._row()
        ids = [self._model._material_id(m) for m in materials]

        def apply(d: Dict[str, Any]) -> None:
            assigned = d["piezometricLine"].setdefault("materialAssignment", {})
            for mid in [k for k, v in assigned.items() if v == self._id]:
                del assigned[mid]
            for mid in ids:
                assigned[mid] = self._id

        self._model._change(apply)

    def remove(self) -> None:
        """Remove the line (and its material assignments)."""
        self._row()

        def apply(d: Dict[str, Any]) -> None:
            p = d["piezometricLine"]
            p["lines"] = [r for r in p["lines"] if r["id"] != self._id]
            assigned = p.get("materialAssignment") or {}
            for mid in [k for k, v in assigned.items() if v == self._id]:
                del assigned[mid]
            for k in ("activeLineId", "mainLineId"):
                if p.get(k) == self._id:
                    p[k] = p["lines"][0]["id"] if p["lines"] else None
            if not p["lines"]:
                p["enabled"] = False

        self._model._change(apply)


class DistributedLoad(_Item):
    """A distributed load (Distributed loads): ``q`` (kPa) on the ground
    from ``x`` = (x1, x2) (m), ``direction`` "vertical" or "normal";
    ``excess_pore_pressure`` maps material names to the ratio Δu/q."""

    _list = "udls"
    _what = "distributed load"

    def __repr__(self) -> str:
        return "DistributedLoad(x={!r}, q={!r})".format(self.x, self.q)

    @property
    def x(self) -> Tuple[float, float]:
        r = self._row()
        return (r["x1"], r["x2"])

    @x.setter
    def x(self, x: Any) -> None:
        self._row()
        x1, x2 = self._model._load_range(x)
        for key, v in (("x1", x1), ("x2", x2)):
            if self._expression(key):
                raise _expression_error("The distributed load's " + key, self._expression(key))

        def apply(d: Dict[str, Any]) -> None:
            row = next(r for r in d["udls"] if r["id"] == self._id)
            row["x1"], row["x2"] = x1, x2

        self._model._change(apply)

    q = _field("magnitude", "q", lambda v: _positive(v, "q"), doc="The load (kPa).")

    @property
    def direction(self) -> str:
        return str(self._row().get("direction") or "vertical")

    @direction.setter
    def direction(self, value: str) -> None:
        _choice("vertical", "normal")(value)
        self._set("direction", None if value == "vertical" else value, "direction")

    @property
    def excess_pore_pressure(self) -> Dict[str, float]:
        names = {m["id"]: m["name"] for m in self._model.data["materials"]}
        return {names[e["materialId"]]: e["ratio"] for e in self._row().get("excessPorePressure") or [] if e["materialId"] in names}

    @excess_pore_pressure.setter
    def excess_pore_pressure(self, ratios: Optional[Dict[Any, float]]) -> None:
        self._set("excessPorePressure", self._model._excess(ratios), "excess pore pressure")


class LineLoad(_Item):
    """A line load (Line loads): ``p`` (kN/m) at ``x`` (m), ``angle`` from
    the downward vertical (°, positive towards +x), ``y`` the load point's
    elevation on a wall face (None: on the ground)."""

    _list = "lineLoads"
    _what = "line load"

    def __repr__(self) -> str:
        return "LineLoad(x={!r}, p={!r})".format(self.x, self.p)

    @property
    def x(self) -> float:
        """Where the load acts (m)."""
        return float(self._row()["x"])

    @x.setter
    def x(self, value: float) -> None:
        self._row()
        x = _number(value, "x")
        self._model._within_x(x, "Line load")
        self._set("x", x, "x")

    p = _field("magnitude", "p", lambda v: _positive(v, "p"), doc="The load (kN/m).")

    @property
    def angle(self) -> float:
        return float(self._row().get("angle") or 0.0)

    @angle.setter
    def angle(self, value: float) -> None:
        self._set("angle", _angle(value) or None, "angle")

    y = _field("y", "y", lambda v: _number(v, "y"), doc="The load point's elevation (m), or None: on the ground.", optional=True)


def _angle(v: Any) -> float:
    a = _number(v, "angle")
    if abs(a) > 90:
        raise ValueError("angle must be from -90 to 90°, not {!r}".format(v))
    return a


# reinforcement: attribute -> row key (the app's ReinforcementRow)
_REINFORCEMENT_FIELDS = {
    "label": "label",
    "tensile_capacity": "tensileCapacity",
    "spacing": "spacing",
    "pullout": "pullout",
    "bond_strength": "bondStrength",
    "bonded_length": "bondedLength",
    "prestress": "prestress",
    "adhesion": "adhesion",
    "interface_friction": "interfaceFriction",
    "scale_factor": "scaleFactor",
    "min_embedment": "minEmbedment",
    "development_length1": "developmentLength1",
    "development_length2": "developmentLength2",
    "end1_capacity": "end1Capacity",
    "end2_capacity": "end2Capacity",
    "direction": "direction",
    "application": "application",
}
_PILE_FIELDS = {
    "label": "label",
    "mode": "mode",
    "force": "force",
    "diameter": "diameter",
    "spacing": "spacing",
    "shear_capacity": "shearCapacity",
    "moment_capacity": "momentCapacity",
    "bending_stiffness": "bendingStiffness",
    "angle": "angle",
    "direction": "direction",
    "application": "application",
    "location": "location",
}


def _nn(what: str) -> Callable[[Any], float]:
    return lambda v: _non_negative(v, what)


def _pos(what: str) -> Callable[[Any], float]:
    return lambda v: _positive(v, what)


def _scale_factor(v: Any) -> float:
    a = _positive(v, "scale_factor")
    if a > 1:
        raise ValueError("scale_factor must be at most 1, not {!r}".format(v))
    return a


def _text(v: Any) -> str:
    if not isinstance(v, str):
        raise TypeError("A label is text, not {!r}".format(v))
    return v


class Reinforcement(_Item):
    """A reinforcement element (Reinforcement): from ``start`` (the head,
    at the face) to ``end``, ``kind`` "anchor", "tieback", "nail" or
    "geosynthetic"; the other properties are the app's fields
    (``tensile_capacity`` kN, ``spacing`` m, ``pullout`` "none", "bond",
    "interface" or "development", ``bond_strength`` kN/m, ``bonded_length``
    m, ``prestress`` kN, ``adhesion`` kPa, ``interface_friction`` °,
    ``scale_factor`` (α on the interface friction: 0.8, the default, for a
    geogrid, 0.6 for a geotextile, 1 for none), ``min_embedment`` m (an
    element with interface pullout that reaches less behind the slip surface
    carries nothing there; default 1, 0 for no minimum),
    ``development_length1`` and ``2`` m, ``end1_capacity`` and
    ``end2_capacity`` kN, ``direction`` "axial", "tangent" or "bisector",
    ``application`` "active" or "passive", ``label``)."""

    _list = "reinforcements"
    _what = "reinforcement"

    def __repr__(self) -> str:
        return "Reinforcement({!r}, start={!r}, end={!r})".format(self.kind, self.start, self.end)

    kind = _field("type", "kind", _choice("anchor", "tieback", "nail", "geosynthetic"))
    start = _ends_property(0, "The head (x, y), at the face (m).")
    end = _ends_property(1, "The far end (x, y) (m).")
    label = _field("label", "label", _text, optional=True)
    tensile_capacity = _field("tensileCapacity", "tensile capacity", _nn("tensile_capacity"))
    spacing = _field("spacing", "spacing", _pos("spacing"))
    pullout = _field("pullout", "pullout", _choice("none", "bond", "interface", "development"))
    bond_strength = _field("bondStrength", "bond strength", _nn("bond_strength"))
    bonded_length = _field("bondedLength", "bonded length", _nn("bonded_length"))
    prestress = _field("prestress", "prestress", _nn("prestress"), optional=True)
    adhesion = _field("adhesion", "adhesion", _nn("adhesion"))
    interface_friction = _field("interfaceFriction", "interface friction", _nn("interface_friction"))
    scale_factor = _field("scaleFactor", "scale factor", _scale_factor)
    min_embedment = _field("minEmbedment", "minimum embedment", _nn("min_embedment"))
    development_length1 = _field("developmentLength1", "development length 1", _nn("development_length1"), optional=True)
    development_length2 = _field("developmentLength2", "development length 2", _nn("development_length2"), optional=True)
    end1_capacity = _field("end1Capacity", "end 1 capacity", _nn("end1_capacity"))
    end2_capacity = _field("end2Capacity", "end 2 capacity", _nn("end2_capacity"))
    direction = _field("direction", "direction", _choice("axial", "tangent", "bisector"))
    application = _field("application", "application", _choice("active", "passive"))


class Pile(_Item):
    """A pile row or sheet pile wall (Reinforcement › Piles): from
    ``start`` (top) to ``end``, ``kind`` "pile" or "sheet-pile"; the other
    properties are the app's fields (``mode`` "force" or "ito-matsui",
    ``force`` kN/m, ``diameter`` m, ``spacing`` m, ``shear_capacity`` kN,
    ``moment_capacity`` kNm, ``bending_stiffness`` kNm², ``angle`` °,
    ``direction`` "tangent", "perpendicular" or "angle", ``application``
    "active" or "passive", ``location`` "centroid" or "slip-surface",
    ``label``)."""

    _list = "piles"
    _what = "pile"

    def __repr__(self) -> str:
        return "Pile({!r}, start={!r}, end={!r})".format(self.kind, self.start, self.end)

    kind = _field("type", "kind", _choice("pile", "sheet-pile"))
    start = _ends_property(0, "The top (x, y) (m).")
    end = _ends_property(1, "The toe (x, y) (m).")
    label = _field("label", "label", _text, optional=True)
    mode = _field("mode", "mode", _choice("force", "ito-matsui"))
    force = _field("force", "force", _nn("force"))
    diameter = _field("diameter", "diameter", _pos("diameter"))
    spacing = _field("spacing", "spacing", _pos("spacing"))
    shear_capacity = _field("shearCapacity", "shear capacity", _nn("shear_capacity"))
    moment_capacity = _field("momentCapacity", "moment capacity", _nn("moment_capacity"))
    bending_stiffness = _field("bendingStiffness", "bending stiffness", _nn("bending_stiffness"), optional=True)
    angle = _field("angle", "angle", lambda v: _number(v, "angle"))
    direction = _field("direction", "direction", _choice("tangent", "perpendicular", "angle"), optional=True)
    application = _field("application", "application", _choice("active", "passive"))
    location = _field("location", "location", _choice("centroid", "slip-surface"), optional=True)


# every field of the app's rows has its property
assert all(hasattr(Reinforcement, a) for a in _REINFORCEMENT_FIELDS)
assert all(hasattr(Pile, a) for a in _PILE_FIELDS)


class CustomSurface(_Item):
    """A custom slip surface (Custom surfaces): a circle (``center``,
    ``radius``) or a polyline (``points``)."""

    _list = "customSearchPlanes"
    _what = "custom surface"

    def __repr__(self) -> str:
        if self.points is not None:
            return "CustomSurface(points={!r})".format(self.points)
        return "CustomSurface(center={!r}, radius={!r})".format(self.center, self.radius)

    @property
    def center(self) -> Optional[Point]:
        r = self._row()
        return None if r.get("points") is not None else (r["cx"], r["cy"])

    @property
    def radius(self) -> Optional[float]:
        r = self._row()
        return None if r.get("points") is not None else r["radius"]

    @property
    def points(self) -> Optional[List[Point]]:
        pts = self._row().get("points")
        return None if pts is None else _tuples(pts)


class BlockSearchObject(_Item):
    """A block search object: the polyline (``points``) along which a block
    search places its base."""

    _list = "blockSearchObjects"
    _what = "block search object"

    def __repr__(self) -> str:
        return "BlockSearchObject({!r})".format(self.points)

    @property
    def points(self) -> List[Point]:
        return _tuples(self._row()["points"])

    @points.setter
    def points(self, points: Any) -> None:
        self._set("points", _pts(_points(points, "block search object", 1)), "points")


# ── the model ───────────────────────────────────────────────────────────


def _left_to_the_first_material(model: Dict[str, Any], definition: Dict[str, Any]) -> List[Tuple[Tuple[float, float], str]]:
    """The regions of ``definition`` that ``model`` assigns no material to
    (a point in each, and the material it takes), for a model with more
    than one material: with one there is nothing to choose."""
    if len(model.get("materials") or []) < 2:
        return []
    assigned = [tuple(a.get("point") or ()) for a in model.get("regionMaterials") or []]

    def by_the_model(p: Sequence[float]) -> bool:
        return any(len(q) == 2 and abs(q[0] - p[0]) < 1e-9 and abs(q[1] - p[1]) < 1e-9 for q in assigned)

    return [
        ((float(a["point"][0]), float(a["point"][1])), str(a.get("materialName")))
        for a in definition.get("regionAssignments") or []
        if not by_the_model(a["point"])
    ]


def _as_saved(value: Any) -> Any:
    """``value`` as the native ``saved_result`` returns it: sequences as
    lists and the keys of every object in order."""
    if isinstance(value, dict):
        return {key: _as_saved(value[key]) for key in sorted(value)}
    if isinstance(value, (list, tuple)):
        return [_as_saved(item) for item in value]
    return value


class Model:
    """One model: the exterior, materials, water, loads, support, search and
    options, its result and its run (see the module's docs).

    ``Model(name, orientation="ltr")`` is a new, empty model (add it to a
    project with ``Project.add_model``); ``Model.from_definition(doc)``
    reads an analysis document. A model of an opened project comes from
    ``project.models`` or ``project.model(name)``.
    """

    def __init__(self, name: str = "Model 1", orientation: str = "ltr"):
        _check_orientation(orientation)
        data = _stub(id="model-1", name=_check_name(name), orientation=orientation)
        data["coordinates"] = []
        data["materials"] = []
        # the sheet's title is the model's name, as for a model from an analysis document
        data["projectInfo"]["title"] = data["name"]
        self.data: Dict[str, Any] = data
        self._saved: Optional[Dict[str, Any]] = None
        # the options the saved result was computed with
        self._saved_options: Optional[Dict[str, Any]] = None
        self.backgrounds: List[Dict[str, Any]] = []
        self._result: Optional[Result] = None
        self._project: Optional[Any] = None
        # built here: its sheet is the app's for a new model, fitted to the model when drawn
        self._fits_sheet = True

    @classmethod
    def _of(cls, data: Dict[str, Any], saved: Optional[Dict[str, Any]], backgrounds: List[Dict[str, Any]]) -> "Model":
        m = cls.__new__(cls)
        m.data = data
        m._saved = saved
        m._saved_options = copy.deepcopy(data.get("options")) if saved else None
        m.backgrounds = backgrounds
        m._result = None
        m._project = None
        # read from a project file: drawn with its own sheet
        m._fits_sheet = False
        return m

    def __repr__(self) -> str:
        return "Model({!r})".format(self.name)

    # ── the model as the app reads it ──

    def _ready(self) -> bool:
        return len(self.data.get("coordinates") or []) >= 3 and bool(self.data.get("materials"))

    def _need_ready(self, what: str) -> None:
        if len(self.data.get("coordinates") or []) < 3:
            raise ValueError("Model {!r} has no exterior; set it before {}".format(self.name, what))
        if not self.data.get("materials"):
            raise ValueError("Model {!r} has no materials; add one before {}".format(self.name, what))

    def _change(
        self,
        apply: Callable[[Dict[str, Any]], None],
        kept: Optional[Callable[[], bool]] = None,
        what: str = "",
        value: Any = None,
        held: Optional[Callable[[], Any]] = None,
    ) -> None:
        """Apply a change to a copy of the model's dict, read it as the app
        does when it opens the project (a model without an exterior or a
        material is read with a stand-in one), and keep it; ``kept`` says
        whether the app kept the value, else the change is undone and
        ``held()`` (what the app would hold) is in the message."""
        before = dict(self.data)  # the change is made to a copy: the old members stay as they are
        work = copy.deepcopy(self.data)
        apply(work)
        no_exterior = len(work.get("coordinates") or []) < 3
        no_material = not work.get("materials")
        if no_exterior:
            work["coordinates"] = _STUB_COORDINATES
        if no_material:
            work["materials"] = [_STUB_MATERIAL]
        new = _native.normalize_model(work)
        if no_exterior:
            new["coordinates"] = []
        if no_material:
            new["materials"] = []
        self.data.clear()
        self.data.update(new)
        if kept is not None and not kept():
            got = held() if held is not None else None
            self.data.clear()
            self.data.update(before)
            option = _ALL_OPTION_FIELDS.get(what[len("options."):]) if what.startswith("options.") else None
            allowed = _OPTION_RANGES.get(option[0]) if option else None
            raise ValueError(
                "{} = {!r} is not a value the app keeps ({}it would hold {})".format(
                    what,
                    value,
                    "the app takes {}; ".format(allowed) if allowed else "",
                    # (a whole number the app holds as a float: 100000, not 100000.0)
                    repr(int(got)) if isinstance(got, float) and got.is_integer() and abs(got) < 1e15 else repr(got),
                )
            )

    # ── identity ──

    @property
    def id(self) -> str:
        return str(self.data.get("id", ""))

    @property
    def name(self) -> str:
        return str(self.data.get("name", ""))

    @name.setter
    def name(self, value: str) -> None:
        name = _check_name(value)
        if self._project is not None and any(m is not self and m.name == name for m in self._project.models):
            raise ValueError("A model named {!r} exists already".format(name))
        old = self.name

        def rename(d: Dict[str, Any]) -> None:
            d["name"] = name
            # a model built here: its sheet's title follows the name until it is given one of its own
            info = d.get("projectInfo")
            if self._fits_sheet and isinstance(info, dict) and info.get("title") == old:
                info["title"] = name

        self._change(rename)

    @property
    def orientation(self) -> str:
        """"ltr" (the slope slides to the right) or "rtl" (to the left).
        Setting it does not move any point."""
        return str(self.data.get("orientation", "ltr"))

    @orientation.setter
    def orientation(self, value: str) -> None:
        _check_orientation(value)
        self._change(lambda d: d.__setitem__("orientation", value))

    # ── geometry ──

    @property
    def exterior(self) -> List[Point]:
        """The outline of the model (Exterior): a closed polygon of (x, y)
        points (m)."""
        return _tuples(self.data.get("coordinates"))

    @exterior.setter
    def exterior(self, points: Any) -> None:
        exprs = self.data.get("coordinateExpressions") or []
        expr = next((e.get("x") or e.get("y") for e in exprs if e.get("x") or e.get("y")), None)
        if expr:
            raise _expression_error("The exterior", expr)
        pts = _points(points, "exterior", 3)
        ring = pts[:-1] if len(pts) > 3 and pts[0] == pts[-1] else pts
        if _area(ring) == 0:
            raise ValueError("exterior encloses no area")
        self._change(lambda d: d.__setitem__("coordinates", _pts(pts)))

    def _need_exterior(self, what: str) -> List[Point]:
        ext = self.exterior
        if len(ext) < 3:
            raise ValueError("Set the exterior before {}".format(what))
        return ext

    def _tolerance(self) -> float:
        ext = self._need_exterior("this")
        xs, ys = [p[0] for p in ext], [p[1] for p in ext]
        return _ON_EDGE * max(max(xs) - min(xs), max(ys) - min(ys), 1.0)

    def _within_x(self, x: float, what: str) -> None:
        xs = [p[0] for p in self._need_exterior("this")]
        lo, hi, tol = min(xs), max(xs), self._tolerance()
        if x < lo - tol or x > hi + tol:
            raise ValueError("{} x = {} is outside the model (x from {} to {})".format(what, x, lo, hi))

    def _on_or_outside(self, p: Point) -> bool:
        ext = self._need_exterior("this")
        tol = self._tolerance()
        on_edge = any(_distance_to_segment(p, a, b) <= tol for a, b in zip(ext, ext[1:] + ext[:1]))
        return on_edge or not _inside(p, ext)

    def _boundary_points(self, points: Any, skip: Optional[str] = None) -> List[List[float]]:
        pts = _points(points, "interior boundary", 2)
        self._need_exterior("adding an interior boundary")
        tol = self._tolerance()
        others = [_tuples(b["coordinates"]) for b in self.data["materialBoundaries"] if b["id"] != skip]

        def on_other(p: Point) -> bool:
            return any(_distance_to_segment(p, a, b) <= tol for o in others for a, b in zip(o, o[1:]))

        for end, p in (("start", pts[0]), ("end", pts[-1])):
            if not (self._on_or_outside(p) or on_other(p)):
                raise ValueError(
                    "The interior boundary's {} ({}, {}) is inside the model; "
                    "extend it to the exterior or to another boundary.".format(end, p[0], p[1])
                )
        return _pts(pts)

    def add_interior_boundary(self, points: Any) -> InteriorBoundary:
        """A line between materials (Interior boundaries). Both ends lie on
        the exterior (or beyond it) or on an earlier boundary, never loose
        inside the model."""
        pts = self._boundary_points(points)
        row_id = self._new_id("bnd", self.data["materialBoundaries"])
        self._change(lambda d: d["materialBoundaries"].append({"id": row_id, "coordinates": pts}))
        return InteriorBoundary(self, row_id)

    @property
    def interior_boundaries(self) -> List[InteriorBoundary]:
        return [InteriorBoundary(self, b["id"]) for b in self.data["materialBoundaries"]]

    # ── materials ──

    def add_material(
        self,
        name: str,
        *,
        gamma: Optional[float] = None,
        c: Optional[float] = None,
        phi: Optional[float] = None,
        su: Optional[float] = None,
        gamma_sat: Optional[float] = None,
        model: Optional[Dict[str, Any]] = None,
        color: Optional[str] = None,
        depth_range: Optional[Tuple[float, float]] = None,
    ) -> Material:
        """A material (Materials) with drained strength (``c`` kPa, ``phi``
        °) or undrained strength (``su`` kPa); ``gamma`` and ``gamma_sat``
        are the unit weights above and below the water (kN/m³). Give
        ``gamma_sat`` whenever the material can be below a piezometric line.
        Any other kind: ``model``, the engine's material model dict (then
        none of the strengths). ``color`` defaults to the app's next colour."""
        if not isinstance(name, str) or not name.strip():
            raise ValueError("A material needs a name")
        if self._material_named(name, required=False) is not None:
            raise ValueError("A material named {!r} exists already".format(name))
        if model is not None:
            if any(v is not None for v in (gamma, c, phi, su, gamma_sat)):
                raise ValueError("Give either model or the strengths and unit weights for {!r}, not both".format(name))
            _check_material_model(model, name)
            model = copy.deepcopy(model)
        else:
            if gamma is None:
                raise ValueError("{!r} needs gamma (the unit weight, kN/m³)".format(name))
            model = _material_model(name, gamma, c, phi, su, gamma_sat)
            _check_material_model(model, name)  # (as the setters: a value out of range is not dropped)
        materials = self.data["materials"]
        row: Dict[str, Any] = {
            "id": self._new_id("mat", materials),
            "name": name,
            "color": _color(color) if color is not None else _MATERIAL_COLORS[len(materials) % len(_MATERIAL_COLORS)],
            "model": model,
        }
        if depth_range is not None:
            row["depthRange"] = list(_range(depth_range, "depth_range"))
        self._change(lambda d: d["materials"].append(row))
        return Material(self, row["id"])

    @property
    def materials(self) -> List[Material]:
        return [Material(self, m["id"]) for m in self.data["materials"]]

    def material(self, name: str) -> Material:
        """The material of this name."""
        m = self._material_named(name, required=True)
        assert m is not None
        return m

    def _material_named(self, name: str, required: bool) -> Optional[Material]:
        found = [m for m in self.data["materials"] if m["name"] == name]
        if len(found) > 1:
            raise LookupError("{} materials are named {!r}".format(len(found), name))
        if not found:
            if required:
                names = ", ".join(repr(m["name"]) for m in self.data["materials"]) or "none yet"
                raise LookupError("No material named {!r} (materials: {})".format(name, names))
            return None
        return Material(self, found[0]["id"])

    def _material_id(self, material: Union[str, Material]) -> str:
        if isinstance(material, Material):
            if material._model is not self:
                raise ValueError("{!r} is a material of another model".format(material))
            return material._row()["id"]
        return self.material(material)._id

    def assign(self, material: Union[str, Material], at: Any) -> None:
        """Give the region that holds the point ``at`` = (x, y) this material
        (Assign); an earlier assignment of that region is replaced. Assign
        every region of the model."""
        mid = self._material_id(material)
        p = _point(at, "at")
        if self._on_or_outside(p):
            raise ValueError("The point ({}, {}) is not inside the exterior".format(p[0], p[1]))
        earlier = self.data["regionMaterials"]
        regions: List[Optional[int]] = [None] * (len(earlier) + 1)
        if self._ready():
            definition = _native.model_to_definition(self.data)
            regions = _native.region_indices(definition, [[p[0], p[1]]] + [a["point"] for a in earlier])
        target = regions[0]
        others = [a for a, r in zip(earlier, regions[1:]) if target is None or r != target]

        def apply(d: Dict[str, Any]) -> None:
            d["regionMaterials"] = copy.deepcopy(others) + [{"point": [p[0], p[1]], "materialId": mid}]

        self._change(apply)

    @property
    def assignments(self) -> List[Tuple[Point, str]]:
        """The region assignments: (point, material name)."""
        names = {m["id"]: m["name"] for m in self.data["materials"]}
        return [((a["point"][0], a["point"][1]), names.get(a["materialId"], "")) for a in self.data["regionMaterials"]]

    # ── water ──

    def _water_points(self, points: Any) -> List[List[float]]:
        pts = _points(points, "piezometric line", 2)
        for (x1, _), (x2, _) in zip(pts, pts[1:]):
            if x2 < x1:
                raise ValueError("The piezometric line must run from left to right (x goes back at {})".format(x2))
        for i, (x, _) in enumerate(pts):
            self._within_x(x, "Piezometric line point {}".format(i + 1))
        return _pts(pts)

    def add_piezometric_line(
        self,
        points: Any,
        *,
        name: Optional[str] = None,
        materials: Optional[Sequence[Union[str, Material]]] = None,
        free_water: bool = True,
    ) -> PiezometricLine:
        """A piezometric line (m), from left to right across the model
        (Piezometric lines). The first is the main line, for every material
        no line is assigned to; ``materials`` are the materials that use this
        one. With ``free_water`` (the default) water above the ground acts
        on it, as in a lake or a ditch; without, the line is cut at the
        ground. It holds for every line of the model."""
        if not isinstance(free_water, bool):
            raise TypeError("free_water must be True or False")
        pts = self._water_points(points)
        piezo = self.data["piezometricLine"]
        lines = piezo["lines"]
        if lines and piezo.get("freeWater", True) != free_water:
            raise ValueError(
                "free_water holds for every line of a model; this model's lines have free_water={}".format(piezo.get("freeWater", True))
            )
        ids = [self._material_id(m) for m in materials or []]
        row = {
            "id": self._new_id("piezo", lines),
            "name": name if name is not None else "Line {}".format(len(lines) + 1),
            "color": _PIEZO_COLORS[len(lines) % len(_PIEZO_COLORS)],
            "coordinates": pts,
        }

        def apply(d: Dict[str, Any]) -> None:
            p = d["piezometricLine"]
            p["lines"].append(row)
            p["enabled"] = True
            p["freeWater"] = free_water
            if not p.get("activeLineId"):
                p["activeLineId"] = row["id"]
            if not p.get("mainLineId"):
                p["mainLineId"] = p["lines"][0]["id"]
            assigned = p.setdefault("materialAssignment", {})
            for mid in ids:
                assigned[mid] = row["id"]

        self._add_row(apply, lambda: self.data["piezometricLine"]["lines"], row, "Piezometric line")
        return PiezometricLine(self, str(row["id"]))

    @property
    def piezometric_lines(self) -> List[PiezometricLine]:
        return [PiezometricLine(self, r["id"]) for r in self.data["piezometricLine"]["lines"]]

    # ── loads ──

    def _load_range(self, x: Any) -> Tuple[float, float]:
        x1, x2 = _range(x, "x")
        if x1 == x2:
            raise ValueError("A distributed load needs x1 < x2")
        self._within_x(x1, "Distributed load x1")
        self._within_x(x2, "Distributed load x2")
        return x1, x2

    def _excess(self, ratios: Optional[Dict[Any, float]]) -> Optional[List[Dict[str, Any]]]:
        if not ratios:
            return None
        rows = [{"materialId": self._material_id(m), "ratio": _non_negative(r, "excess pore pressure ratio")} for m, r in ratios.items()]
        for row in rows:
            if row["ratio"] > 1:
                raise ValueError("The excess pore pressure ratio Δu/q is from 0 to 1, not {!r}".format(row["ratio"]))
        return rows

    def add_distributed_load(
        self,
        x: Any,
        q: float,
        direction: str = "vertical",
        *,
        excess_pore_pressure: Optional[Dict[Any, float]] = None,
    ) -> DistributedLoad:
        """A distributed load ``q`` (kPa) on the ground from x = (x1, x2) (m)
        (Distributed loads); ``direction`` "vertical" (per horizontal meter)
        or "normal" (normal to the ground); ``excess_pore_pressure`` maps
        materials to the excess pore pressure the load causes in them, as a
        ratio of q."""
        x1, x2 = self._load_range(x)
        _choice("vertical", "normal")(direction)
        row: Dict[str, Any] = {"id": self._new_id("udl", self.data["udls"]), "magnitude": _positive(q, "q"), "x1": x1, "x2": x2}
        if direction != "vertical":
            row["direction"] = direction
        excess = self._excess(excess_pore_pressure)
        if excess:
            row["excessPorePressure"] = excess
        self._add_row(lambda d: d["udls"].append(row), lambda: self.data["udls"], row, "Distributed load")
        return DistributedLoad(self, row["id"])

    @property
    def distributed_loads(self) -> List[DistributedLoad]:
        return [DistributedLoad(self, r["id"]) for r in self.data["udls"]]

    def add_line_load(self, x: float, p: float, angle: float = 0.0, y: Optional[float] = None) -> LineLoad:
        """A line load ``p`` (kN/m) at ``x`` (m) (Line loads); ``angle`` from
        the downward vertical (°, positive towards +x); ``y`` the elevation
        of the load point for a load on a wall face (default: on the ground
        at x)."""
        xv = _number(x, "x")
        self._within_x(xv, "Line load")
        a = _angle(angle)
        row: Dict[str, Any] = {"id": self._new_id("ll", self.data["lineLoads"]), "magnitude": _positive(p, "p"), "x": xv}
        if a != 0:
            row["angle"] = a
        if y is not None:
            row["y"] = _number(y, "y")
        self._add_row(lambda d: d["lineLoads"].append(row), lambda: self.data["lineLoads"], row, "Line load")
        return LineLoad(self, row["id"])

    @property
    def line_loads(self) -> List[LineLoad]:
        return [LineLoad(self, r["id"]) for r in self.data["lineLoads"]]

    def _add_row(self, apply: Callable[[Dict[str, Any]], None], rows: Callable[[], List[Dict[str, Any]]], row: Dict[str, Any], what: str) -> None:
        """Add ``row`` with ``apply`` and see that the app keeps every value
        of it; else the model is left as it was and the value is named."""
        before = dict(self.data)
        self._change(apply)
        kept = next((r for r in rows() if r.get("id") == row["id"]), None) or {}
        for key, value in row.items():
            if kept.get(key) != value:
                held = kept.get(key)
                self.data.clear()
                self.data.update(before)
                raise ValueError(
                    "{} {} = {!r} is not a value the app keeps ({})".format(
                        what, key, value, "it would hold {!r}".format(held) if held is not None else "it would drop it"
                    )
                )

    # ── support ──

    def _support(self, key: str, prefix: str, fields: Dict[str, str], kind: str, start: Any, end: Any, values: Dict[str, Any]) -> str:
        unknown = sorted(set(values) - set(fields))
        if unknown:
            raise TypeError("Unknown {} field(s): {} (the fields: {})".format(prefix, ", ".join(unknown), ", ".join(fields)))
        x1, y1 = _point(start, "start")
        x2, y2 = _point(end, "end")
        rows = self.data.setdefault(key, []) or []
        row: Dict[str, Any] = {"id": self._new_id(prefix, rows), "type": kind, "x1": x1, "y1": y1, "x2": x2, "y2": y2}
        for attr, v in values.items():
            if v is not None:
                row[fields[attr]] = v
        filled = _filled(key, row)
        for attr, v in values.items():
            if v is not None and filled.get(fields[attr]) != v:
                raise ValueError("{} = {!r} is not a value the app keeps".format(attr, v))

        def apply(d: Dict[str, Any]) -> None:
            d[key] = list(d.get(key) or []) + [filled]

        self._change(apply)
        return str(filled["id"])

    def add_reinforcement(self, start: Any, end: Any, kind: str = "anchor", **fields: Any) -> Reinforcement:
        """A reinforcement element from ``start`` (the head, at the face) to
        ``end`` (Reinforcement), ``kind`` "anchor", "tieback", "nail" or
        "geosynthetic"; the fields not given are the app's for the kind
        (see ``Reinforcement``)."""
        _choice("anchor", "tieback", "nail", "geosynthetic")(kind)
        return Reinforcement(self, self._support("reinforcements", "reinf", _REINFORCEMENT_FIELDS, kind, start, end, fields))

    @property
    def reinforcements(self) -> List[Reinforcement]:
        return [Reinforcement(self, r["id"]) for r in self.data.get("reinforcements") or []]

    def add_pile(self, start: Any, end: Any, kind: str = "pile", **fields: Any) -> Pile:
        """A pile row or sheet pile wall from ``start`` (top) to ``end``,
        ``kind`` "pile" or "sheet-pile"; the fields not given are the app's
        (see ``Pile``)."""
        _choice("pile", "sheet-pile")(kind)
        return Pile(self, self._support("piles", "pile", _PILE_FIELDS, kind, start, end, fields))

    @property
    def piles(self) -> List[Pile]:
        return [Pile(self, r["id"]) for r in self.data.get("piles") or []]

    # ── search ──

    def search_limits(self, entry: Any = None, exit: Any = None) -> None:
        """Where slip surfaces may enter and exit the ground (Search limits):
        entry = (x1, x2) and exit = (x1, x2), in m. ``search_limits(None)``
        turns the limits off (the whole slope is searched)."""
        if entry is None and exit is None:
            self._change(lambda d: d["analysisLimits"].__setitem__("enabled", False))
            return
        e = _range(entry, "entry")
        x = _range(exit, "exit")
        for what, v in (("Entry x1", e[0]), ("Entry x2", e[1]), ("Exit x1", x[0]), ("Exit x2", x[1])):
            self._within_x(v, what)
        limits = {"enabled": True, "entryLeftX": e[0], "entryRightX": e[1], "exitLeftX": x[0], "exitRightX": x[1]}
        self._change(lambda d: d.__setitem__("analysisLimits", limits))

    def add_custom_surface(self, center: Any = None, radius: Optional[float] = None, *, points: Any = None) -> CustomSurface:
        """A custom slip surface (Custom surfaces), analysed with the
        search: a circle (``center`` (x, y), ``radius``, m) or a polyline
        (``points``)."""
        planes = self.data["customSearchPlanes"]
        row_id = self._new_id("csp", planes)
        if points is not None:
            if center is not None or radius is not None:
                raise ValueError("A custom surface is a circle (center, radius) or a polyline (points), not both")
            row: Dict[str, Any] = {"id": row_id, "cx": 0, "cy": 0, "radius": 0, "points": _pts(_points(points, "custom surface", 2))}
        else:
            if center is None or radius is None:
                raise ValueError("A circular custom surface needs center and radius")
            cx, cy = _point(center, "center")
            row = {"id": row_id, "cx": cx, "cy": cy, "radius": _positive(radius, "radius")}
        self._change(lambda d: d["customSearchPlanes"].append(row))
        return CustomSurface(self, row_id)

    @property
    def custom_surfaces(self) -> List[CustomSurface]:
        return [CustomSurface(self, r["id"]) for r in self.data["customSearchPlanes"]]

    @property
    def custom_surfaces_only(self) -> bool:
        """Analyse the custom surfaces only, without a search."""
        return bool(self.data.get("customPlanesOnly"))

    @custom_surfaces_only.setter
    def custom_surfaces_only(self, value: bool) -> None:
        if not isinstance(value, bool):
            raise TypeError("custom_surfaces_only must be True or False")
        self._change(lambda d: d.__setitem__("customPlanesOnly", value))

    def add_block_search_object(self, points: Any) -> BlockSearchObject:
        """A search object of a block search (``options.search_method =
        "block"``): one point is a fixed point, two a line, three or more a
        window. Each trial surface takes one point of every object, joined
        from left to right as the block's base, so a base along a layer
        takes two objects (one under the crest, one under the toe)."""
        rows = self.data.get("blockSearchObjects") or []
        row = {"id": self._new_id("bso", rows), "points": _pts(_points(points, "block search object", 1))}
        self._change(lambda d: d.__setitem__("blockSearchObjects", list(d.get("blockSearchObjects") or []) + [row]))
        return BlockSearchObject(self, str(row["id"]))

    @property
    def block_search_objects(self) -> List[BlockSearchObject]:
        return [BlockSearchObject(self, r["id"]) for r in self.data.get("blockSearchObjects") or []]

    # ── options ──

    @property
    def options(self) -> Options:
        """The analysis options (Options), read and changed in place: the
        same attributes as ``cslope.build.Options``."""

        def changed(key: str, value: Any) -> None:
            def apply(d: Dict[str, Any]) -> None:
                if value is None:
                    d["options"].pop(key, None)
                else:
                    d["options"][key] = value

            self._change(
                apply,
                lambda: _same_option(self.data["options"], key, value),
                "options." + _OPTION_KEYS[key],
                value,
                lambda: self.data["options"].get(key),
            )

        return Options._over(lambda: self.data["options"], changed)

    # ── run and result ──

    @property
    def definition(self) -> Dict[str, Any]:
        """The analysis document the model runs as (``{"format":
        "cslope-analysis", "formatVersion": 1, "definition", "options"}``,
        the engine's JSON), as ``cslope export`` writes it: the app's
        definition in the model's own direction, each region's material
        stated, and the complete options."""
        self._need_ready("its definition")
        from .cli import export_document

        return export_document(self.data)

    def save_definition(self, path: PathLike) -> List[Dict[str, Any]]:
        """Validate ``definition`` and write it to ``path`` (UTF-8 JSON),
        for ``cslope analyse`` or an agent. Raises ``InvalidDefinition`` on
        errors (nothing is written); returns the warnings."""
        import cslope

        doc = self.definition
        issues: List[Dict[str, Any]] = cast(Any, cslope.validate(doc))
        errors = [i for i in issues if i.get("severity", "error") == "error"]
        if errors:
            raise InvalidDefinition(errors)
        with open(path, "w", encoding="utf-8", newline="\n") as f:  # noqa: A001
            f.write(dumps(doc))
        return [i for i in issues if i.get("severity") == "warning"]

    @classmethod
    def from_definition(cls, doc: Union[Dict[str, Any], PathLike], name: str = "Model 1") -> "Model":
        """A model from an analysis document or a bare definition (a dict
        or a file), as the app imports one (File › Import › Analysis
        document)."""
        if not isinstance(doc, dict):
            with open(doc, encoding="utf-8") as f:  # noqa: A001
                doc = json.load(f)
        definition, options = split_document(cast(Dict[str, Any], doc))
        data = _native.definition_to_model(definition, id="model-1", name=_check_name(name), options=options)
        m = cls._of(_native.normalize_model(data), None, [])
        # an analysis document carries no sheet: the app's for a new model, fitted to the model when drawn
        m._fits_sheet = True
        return m

    def analyze(
        self,
        *,
        threads: Optional[int] = None,
        progress: Optional[Callable[[dict], Any]] = None,
        cancel: Any = None,
    ) -> Result:
        """Run the model as the app runs it and keep the result on it (saved
        with the project). ``threads``: the threads that evaluate the trial
        surfaces (None: every core; never more than the machine has cores;
        the result does not depend on it);
        ``progress`` is called with an event dict after each batch of
        surfaces and may return False to cancel; ``cancel`` a
        ``cslope.CancelToken``. Raises ``InvalidDefinition`` for a model the
        engine would not run and ``cslope.EngineError`` when the analysis
        fails (the model keeps no result then)."""
        import cslope

        from .cli import export_document

        self._need_ready("running it")
        # the model as it is now: a change made during the run (from progress,
        # another thread) makes the result out of date, not current
        snapshot = copy.deepcopy(self.data)
        doc = export_document(snapshot)
        issues: List[Dict[str, Any]] = cast(Any, cslope.validate(cast(Any, doc)))
        errors = [i for i in issues if i.get("severity", "error") == "error"]
        if errors:
            raise InvalidDefinition(errors)
        # what the run goes on with, said rather than dropped
        for issue in issues:
            if issue.get("severity") == "warning":
                warnings.warn("Model {!r}: {}".format(self.name, issue.get("message")), InputWarning, stacklevel=2)
        for point, material in _left_to_the_first_material(snapshot, doc["definition"]):
            warnings.warn(
                "Model {!r}: the region at ({:g}, {:g}) has no material assigned and takes the first material, {!r}, "
                "as in the app. Assign it: model.assign(material, at=(x, y)).".format(self.name, point[0], point[1], material),
                InputWarning,
                stacklevel=2,
            )
        data: Dict[str, Any] = cast(Any, cslope.analyse(cast(Any, doc), threads=threads, progress=cast(Any, progress), cancel=cancel))
        if (doc["options"].get("fem") or {}).get("enabled") is True:
            warnings.warn(
                "Model {!r}: its finite element analysis runs in the app only; the limit equilibrium "
                "result is not kept on the model.".format(self.name),
                stacklevel=2,
            )
            return Result(data, doc["options"], model_name=self.name, current=lambda: False, model=self)
        # the engine's own result: its trial surfaces (most of it) do not make the
        # trip to Rust and back, which takes as long as a short search; they are
        # put in the form that trip gives them (lists, keys in order) here
        saved = _native.saved_result(snapshot, result={**data, "allSurfaces": []})
        saved["result"] = {**saved["result"], "allSurfaces": _as_saved(data["allSurfaces"])}
        self._keep(snapshot, saved)
        result = self.result
        assert result is not None
        return result

    analyse = analyze  # the same method, in British spelling

    @property
    def result(self) -> Optional[Result]:
        """The model's result: the one of its last run, or the one saved in
        the project (read without a re-run); None without one. It may be
        out of date (``result_is_current``)."""
        saved = self._saved
        if not saved or saved.get("runState") != "done" or not isinstance(saved.get("result"), dict):
            return None
        if self._result is None or self._result.saved is not saved:
            self._result = Result(
                saved["result"],
                self._saved_options,
                model_name=self.name,
                saved=saved,
                current=lambda: self._saved is saved and self.result_is_current,
                model=self,
            )
        return self._result

    def plot(
        self,
        path: Optional[PathLike] = None,
        *,
        format: Optional[str] = None,  # noqa: A002 - the API's word
        summary_pages: Optional[bool] = None,
        title_line: Optional[bool] = None,
        fit: Optional[bool] = None,
        dpi: int = 150,
        date: Optional[str] = None,
    ) -> bytes:
        """The result sheet, as the app's PDF export draws it (Results ›
        Export › PDF): the model, its result and the sheet's annotations.
        Returns the file's bytes and writes them to ``path`` when given.

        ``format``: "pdf" or "png" (default: from ``path``'s extension, else
        "pdf"; one that contradicts a path named .pdf or .png raises
        ``ValueError``); a PNG is the drawing (page 1) at ``dpi``.
        ``summary_pages`` and ``title_line``: the
        analysis summary after the drawing and the line above it (default:
        the sheet's choice, on unless turned off in the app). ``fit``: fit
        the model, with the critical circle's center and F label where they
        are drawn, to the paper instead of the sheet's view lock (default:
        True for a model built in Python or read from an analysis document
        (``from_definition``), and for a model of a project whose
        sheet still has the app's view of a new model while the model
        reaches outside it; False otherwise). ``date`` (ISO, default today): on the summary pages.
        A result that is not current is drawn with the app's out-of-date
        note. Raises ``ValueError`` without a result (run ``analyse()``)."""
        from .plot import plot

        return plot(
            self,
            None,
            path,
            format=format,
            summary_pages=summary_pages,
            title_line=title_line,
            fit=fit,
            dpi=dpi,
            date=date,
        )

    def show(self, *, title_line: Optional[bool] = None, fit: Optional[bool] = None, dpi: int = 150) -> Optional[str]:
        """Show the result sheet in a window: the drawing (page 1, as
        ``plot(format="png")``) is written to a temporary PNG, opened in
        the program the system shows images with, and its path returned;
        the call does not wait for the window. In a notebook the sheet is
        shown under the cell instead (returns None). ``title_line``,
        ``fit`` and ``dpi`` as ``plot``. Raises ``ValueError`` without a
        result, and ``RuntimeError`` (naming the file written) where there
        is nothing to show an image with."""
        from .plot import show

        return show(self, None, title_line=title_line, fit=fit, dpi=dpi)

    def _repr_png_(self) -> Optional[bytes]:
        """The sheet in a notebook (for a model with a result)."""
        from .plot import repr_png

        return repr_png(self)

    @property
    def error(self) -> Optional[str]:
        """The message of the model's last run when it failed, else None."""
        saved = self._saved
        return str(saved.get("errorMessage")) if saved and saved.get("runState") == "error" else None

    @property
    def min_fos(self) -> Optional[float]:
        """``result.fos``, or None (kept for earlier code)."""
        r = self.result
        return r.fos if r is not None else None

    @property
    def input_hash(self) -> str:
        """The hash of the model's analysis input as it is now (docs/file-format.md section 5)."""
        self._need_ready("its input hash")
        return _native.input_hash_of(self.data)

    @property
    def result_is_current(self) -> bool:
        """Whether there is a saved result and it was computed for the model's input as it is now.
        A result that is not is dropped when the project is saved."""
        return bool(self._saved) and self._ready() and self._saved.get("inputHash") == self.input_hash  # type: ignore[union-attr]

    def set_result(self, result: Dict[str, Any]) -> None:
        """Keep the result of a run of the model as it is now (an ``AnalysisResult`` in
        the model's coordinates, as ``cslope.analyse`` gives it), with its input hash."""
        self._need_ready("keeping a result")
        self._keep(self.data, _native.saved_result(self.data, result=result))

    def set_error(self, message: str) -> None:
        """Keep a failed run of the model as it is now."""
        self._need_ready("keeping a result")
        self._keep(self.data, _native.saved_result(self.data, error=message))

    def _keep(self, data: Dict[str, Any], saved: Dict[str, Any]) -> None:
        self._saved = saved
        self._saved_options = copy.deepcopy(data.get("options"))

    # ── ids ──

    @staticmethod
    def _new_id(prefix: str, rows: List[Dict[str, Any]]) -> str:
        # zero-padded, so that the app's order by id (interior boundaries) is the order added
        used = {r.get("id") for r in rows}
        n = len(rows) + 1
        while "{}-{:03d}".format(prefix, n) in used:
            n += 1
        return "{}-{:03d}".format(prefix, n)


def _same_option(options: Dict[str, Any], key: str, value: Any) -> bool:
    if value is None:
        return key not in options
    if key not in options:
        # the app leaves out an option at its default (both directions off, a circular search, ...)
        return bool(value == _ALL_OPTION_FIELDS[_OPTION_KEYS[key]][1])
    if isinstance(value, dict) and isinstance(options[key], dict):
        # settings the app fills with its defaults (fem, sgi3d): what was given is kept
        return all(options[key].get(k) == v for k, v in value.items())
    return bool(options[key] == value)


def _check_orientation(orientation: Any) -> None:
    if orientation not in ("ltr", "rtl"):
        raise ValueError("orientation must be 'ltr' (slides to the right) or 'rtl' (slides to the left), not {!r}".format(orientation))


def _check_name(name: Any) -> str:
    if not isinstance(name, str) or not name.strip():
        raise ValueError("A model needs a name")
    return name


def _area(poly: List[Point]) -> float:
    return 0.5 * sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(poly, poly[1:] + poly[:1]))

