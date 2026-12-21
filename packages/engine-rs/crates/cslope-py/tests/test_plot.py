"""The result sheet (``Model.plot``, ``Result.plot``, ``cslope plot``, issue
#223): the app's PDF export run in the extension.

tests/data/app-sheets.cslp holds the app's examples and a synthetic model
with their results (made by packages/desktop/scripts/make-sheet-fixture.ts);
tests/data/app-sheets.json the digests of the PDFs the app's export draws of
them (packages/desktop/src/features/pdf/sheet-library.test.ts writes and
checks them). The library must draw the same PDFs, creation date and file id
aside.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
from pathlib import Path

import pytest

import cslope
from cslope import cli, project

HERE = Path(__file__).resolve().parent
SHEETS = HERE / "data" / "app-sheets.cslp"
DIGESTS = HERE / "data" / "app-sheets.json"
# (the app's test draws them with this date and version)
DATE = "2026-12-21"
VERSION = "test"

try:
    import pypdfium2  # noqa: F401

    HAS_PNG = True
except ImportError:  # the plot extra is not installed
    HAS_PNG = False


def comparable(pdf: bytes) -> str:
    """The PDF without its creation date and file id (sheet-library.test.ts)."""
    text = pdf.decode("latin-1")
    text = re.sub(r"/CreationDate \(D:[^)]*\)", "", text)
    return re.sub(r"/ID \[ <[0-9A-Fa-f]*> <[0-9A-Fa-f]*> \]", "", text)


def digest(pdf: bytes) -> str:
    """The digest of sheet-library.test.ts (``digestText``): also without the
    streams' lengths and the byte offsets, each number of more than six decimals rounded to six
    (JavaScript engines differ in the last bit of Math.sin and Math.cos)."""
    text = re.sub(r"/Length \d+", "/Length", comparable(pdf))
    text = re.sub(r"(?m)^\d{10} \d{5} ([fn]) $", r"\1", text)
    text = re.sub(r"startxref\n\d+", "startxref", text)
    text = re.sub(r"-?\d+\.\d{7,}", lambda m: format(float(m.group()), ".6f"), text)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def run(*argv):
    out, err = io.StringIO(), io.StringIO()
    code = cli.main(list(map(str, argv)), out=out, err=err)
    return code, out.getvalue(), err.getvalue()


def new_model() -> cslope.Model:
    m = cslope.Model("Built in Python")
    m.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
    m.add_material("Clay", c=5, phi=30, gamma=19, gamma_sat=20)
    m.search_limits(entry=(5, 15), exit=(35, 45))
    m.options.iterations = 500
    m.options.refined_iterations = 0
    return m


def test_the_pdf_of_each_example_is_the_apps():
    expected = json.loads(DIGESTS.read_text(encoding="utf-8"))
    p = project.open(SHEETS)
    assert sorted(m.name for m in p.models) == sorted(expected)
    for m in p.models:
        assert m.result is not None and m.result.is_current, m.name
        pdf = cslope.plot.sheet_pdf(m.data, m.result.data, date=DATE, version=VERSION)
        assert digest(pdf) == expected[m.name], m.name


def test_model_plot_returns_and_writes_a_pdf(tmp_path):
    m = project.open(SHEETS).model("T-ACADS Simple")
    target = tmp_path / "sheet.pdf"
    data = m.plot(target)
    assert data.startswith(b"%PDF-1.") and data.rstrip().endswith(b"%%EOF")
    assert target.read_bytes() == data
    # the sheet's summary pages: more pages than the drawing alone
    alone = m.result.plot(summary_pages=False)
    assert data.count(b"/Type /Page\n") > alone.count(b"/Type /Page\n") == 1


def test_a_model_built_in_python_is_fitted_to_the_sheet():
    m = new_model()
    with pytest.raises(ValueError, match="no result"):
        m.plot()
    r = m.analyse()
    fitted = r.plot(date=DATE)
    assert fitted.startswith(b"%PDF-")
    # the app's sheet of a new model has the view lock of the example it starts from
    assert digest(fitted) != digest(m.plot(fit=False, date=DATE))
    assert digest(fitted) == digest(m.plot(fit=True, date=DATE))


def test_a_project_built_in_python_and_opened_again_is_still_fitted(tmp_path):
    p = cslope.Project()
    m = p.add_model("Section A")
    m.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
    m.add_material("Clay", c=5, phi=30, gamma=19)
    m.options.iterations = 500
    m.options.refined_iterations = 0
    m.analyse()
    p.save(tmp_path / "site.cslp")
    opened = project.open(tmp_path / "site.cslp").model("Section A")
    # (the sheet keeps the app's view of a new model, which would cut the model off)
    assert digest(opened.plot(date=DATE)) == digest(opened.plot(fit=True, date=DATE))
    assert digest(opened.plot(date=DATE)) != digest(opened.plot(fit=False, date=DATE))
    # a sheet set up for its model is drawn as it is
    example = project.open(SHEETS).model("T-ACADS Simple")
    assert digest(example.plot(date=DATE)) == digest(example.plot(fit=False, date=DATE))


def test_a_result_out_of_date_says_so():
    m = project.open(SHEETS).model("T-ACADS Simple")
    before = m.plot(summary_pages=False)
    m.material(m.materials[0].name).c = 12
    assert not m.result.is_current
    after = m.plot(summary_pages=False)
    assert digest(before) != digest(after)


def test_png_needs_the_plot_extra(tmp_path):
    m = project.open(SHEETS).model("Synthetic sheet")
    if HAS_PNG:
        png = m.plot(tmp_path / "sheet.png", dpi=50)
        assert png.startswith(b"\x89PNG\r\n\x1a\n")
        assert (tmp_path / "sheet.png").read_bytes() == png
        assert m._repr_png_().startswith(b"\x89PNG")
        assert m.result._repr_png_().startswith(b"\x89PNG")
    else:
        with pytest.raises(ImportError, match=r"cslope\[plot\]"):
            m.plot(format="png")
        assert m._repr_png_() is None


def test_format_and_arguments_are_checked(tmp_path):
    m = project.open(SHEETS).model("T-ACADS Simple")
    with pytest.raises(ValueError, match="format"):
        m.plot(format="svg")
    with pytest.raises(ValueError, match="Cannot tell the format"):
        m.plot(tmp_path / "sheet.svg")
    assert cslope.Model("Empty")._repr_png_() is None


def test_cslope_plot_writes_the_sheet(tmp_path):
    target = tmp_path / "out.pdf"
    code, out, err = run("plot", SHEETS, "--model", "Arai & Tagyo (1985)", "-o", target, "--no-summary")
    assert code == 0, err
    assert target.read_bytes().startswith(b"%PDF-")
    assert out.split("\t")[1].strip() == "Arai & Tagyo (1985)"


def test_cslope_plot_runs_a_document_first(tmp_path):
    doc = tmp_path / "slope.json"
    doc.write_text(json.dumps(new_model().definition), encoding="utf-8")
    code, out, err = run("plot", doc, "-o", tmp_path / "slope.pdf")
    assert code == 0, err
    assert "running it" in err
    assert (tmp_path / "slope.pdf").read_bytes().startswith(b"%PDF-")


def test_cslope_plot_refuses_an_unknown_format(tmp_path):
    code, _, err = run("plot", SHEETS, "-o", tmp_path / "sheet.svg")
    assert code == 2
    assert "Cannot tell the format" in err
