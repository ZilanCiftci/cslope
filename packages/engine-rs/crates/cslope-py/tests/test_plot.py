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

import copy
import hashlib
import io
import json
import re
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

import cslope
from cslope import _native, cli, project
from cslope.plot import _NEW_MODEL_LOCK

HERE = Path(__file__).resolve().parent
SHEETS = HERE / "data" / "app-sheets.cslp"
DIGESTS = HERE / "data" / "app-sheets.json"
# (the app's test draws them with this date and version)
DATE = "2026-12-21"
VERSION = "test"
# The app's defaults for a new model (the repository's, not in a wheel).
DEFAULTS = HERE.parents[4] / "packages" / "desktop" / "src" / "store" / "defaults.ts"

try:
    import pypdfium2  # noqa: F401

    HAS_PNG = True
except ImportError:  # installed without its dependencies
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


def test_the_sheet_of_a_model_built_in_python_is_titled_with_its_name(tmp_path):
    m = cslope.Model("Section B")
    assert m.data["projectInfo"]["title"] == "Section B"
    m.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
    m.add_material("Clay", c=5, phi=30, gamma=19)
    m.options.iterations = 500
    m.options.refined_iterations = 0
    m.analyse()
    if HAS_PNG:
        import pypdfium2 as pdfium

        text = pdfium.PdfDocument(m.plot(summary_pages=False, title_line=False, date=DATE))[0].get_textpage().get_text_range()
        assert "Section B" in text and "New slope analysis" not in text
    # the title follows the name
    m.name = "Section C"
    assert m.data["projectInfo"]["title"] == "Section C"
    # until the sheet has a title of its own
    m.data["projectInfo"]["title"] = "Road 40, km 12"
    m.name = "Section D"
    assert m.data["projectInfo"]["title"] == "Road 40, km 12"
    # a model of a project file keeps its sheet's title, whatever its name
    p = cslope.Project()
    e = p.add_model("Section E")
    e.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
    e.add_material("Clay", c=5, phi=30, gamma=19)
    p.save(tmp_path / "site.cslp")
    opened = project.open(tmp_path / "site.cslp").model("Section E")
    opened.name = "Section F"
    assert opened.data["projectInfo"]["title"] == "Section E"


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


def test_a_model_of_an_analysis_document_is_fitted_to_the_sheet(tmp_path):
    # A document carries no sheet: its model is fitted like one built in Python,
    # also a small one that lies inside the app's view of a new model.
    built = cslope.Model("slope")
    built.exterior = [(0, 0), (0, 6), (6, 6), (14, 2), (20, 2), (20, 0)]
    built.add_material("Clay", c=5, phi=30, gamma=19)
    built.options.iterations = 500
    built.options.refined_iterations = 0
    built.analyse()
    doc = tmp_path / "slope.json"
    doc.write_text(json.dumps(built.definition), encoding="utf-8")
    m = cslope.Model.from_definition(doc, name="slope")
    m.analyse()
    fitted = m.plot(summary_pages=False)
    assert digest(fitted) == digest(m.plot(summary_pages=False, fit=True))
    assert digest(fitted) != digest(m.plot(summary_pages=False, fit=False))
    # ... and by the command
    code, _, err = run("plot", doc, "-o", tmp_path / "slope.pdf", "--no-summary")
    assert code == 0, err
    assert digest((tmp_path / "slope.pdf").read_bytes()) == digest(fitted)
    # a model of a project file keeps its sheet's view, also when it is saved and opened again
    p = project.open(SHEETS)
    p.save(tmp_path / "sheets.cslp")
    opened = project.open(tmp_path / "sheets.cslp").model("T-ACADS Simple")
    assert digest(opened.plot(date=DATE)) == digest(opened.plot(fit=False, date=DATE))
    assert digest(opened.plot(date=DATE)) != digest(opened.plot(fit=True, date=DATE))


def small_slope() -> cslope.Model:
    """A low slope, 15 m by 5 m, with the app's options for a new model: its
    critical circle's center lies above the crest (F 2.008)."""
    m = cslope.Model("Small slope")
    m.exterior = [(0, 0), (0, 5), (5, 5), (10, 2), (15, 2), (15, 0)]
    m.add_material("Clay", c=5, phi=30, gamma=19, gamma_sat=20)
    return m


def text_boxes(page, text):
    """Where ``text`` stands on a PDF page: one (left, bottom, right, top) in points per occurrence."""
    textpage = page.get_textpage()
    searcher = textpage.search(text, match_case=True)
    boxes = []
    while True:
        found = searcher.get_next()
        if found is None:
            return boxes
        index, count = found
        chars = [textpage.get_charbox(i) for i in range(index, index + count)]
        boxes.append((min(c[0] for c in chars), min(c[1] for c in chars), max(c[2] for c in chars), max(c[3] for c in chars)))


@pytest.mark.skipif(not HAS_PNG, reason="reads the PDF's text with pypdfium2 (a dependency)")
def test_a_fitted_sheet_shows_the_f_label_clear_of_the_material_table():
    """The fit takes in the critical circle's center and its F label: for a
    low slope they were drawn at the top of the sheet, under the material
    table."""
    import pypdfium2 as pdfium

    m = small_slope()
    r = m.analyse()
    center = r.data["criticalSurface"]
    assert center.get("points") is None and center["cy"] > 5  # a circle, its center above the crest
    label = "{:.3f}".format(r.fos)
    assert label == "2.008"
    document = pdfium.PdfDocument(m.plot(summary_pages=False))
    try:
        page = document[0]
        width, height = page.get_size()
        # (the plot frame: 5 % of the paper on each side, PLOT_MARGINS of the app)
        frame = (0.05 * width, 0.05 * height, 0.95 * width, 0.95 * height)
        inside = [b for b in text_boxes(page, label) if frame[0] < b[0] and b[2] < frame[2] and frame[1] < b[1] and b[3] < frame[3]]
        # (the title line above the frame has F too; the label is the one in the frame)
        assert len(inside) == 1, "the F label {} is not in the plot frame".format(label)
        box = inside[0]
        # The material table, in the frame's top right corner: from its first
        # heading and its last cell (with the cells' padding) to that corner.
        (color,) = text_boxes(page, "Color")
        (angle,) = text_boxes(page, "30°")
        table = (color[0] - 4, angle[1] - 8, frame[2], frame[3])
        assert table[0] < angle[0] < table[2] and table[1] < color[1] < table[3]
        apart = box[2] < table[0] or table[2] < box[0] or box[3] < table[1] or table[3] < box[1]
        assert apart, "the F label {} is under the material table {}".format(box, table)
        # ... and above the crest, where the center is: not clipped at the frame's top
        assert box[1] > 0.5 * height
    finally:
        document.close()


def test_the_view_of_a_new_model_is_the_apps():
    """``_NEW_MODEL_LOCK`` is the view lock of DEFAULT_RESULT_VIEW_SETTINGS
    in the app (checked where the repository is there; a wheel's tests have
    only the first part)."""
    (x0, y0), (x1, y1) = _NEW_MODEL_LOCK
    assert x0 < x1 and y0 < y1
    lock = cslope.Model("New").data["resultViewSettings"]["viewLock"]
    assert (lock["bottomLeft"], lock["topRight"]) == _NEW_MODEL_LOCK
    if not DEFAULTS.is_file():
        return
    text = DEFAULTS.read_text(encoding="utf-8")
    settings = text[text.index("export const DEFAULT_RESULT_VIEW_SETTINGS") :]
    found = re.search(r"viewLock: \{\s*bottomLeft: (\[[^\]]*\]),\s*topRight: (\[[^\]]*\]),?\s*\}", settings)
    assert found, "DEFAULT_RESULT_VIEW_SETTINGS has no viewLock to read"
    assert (json.loads(found.group(1)), json.loads(found.group(2))) == _NEW_MODEL_LOCK


def test_a_result_out_of_date_says_so():
    m = project.open(SHEETS).model("T-ACADS Simple")
    m.material(m.materials[0].name).c = 12
    assert not m.result.is_current
    drawn = m.plot(summary_pages=False, date=DATE)
    said, unsaid = (
        cslope.plot.sheet_pdf(m.data, m.result.data, out_of_date=flag, fit=False, summary_pages=False, date=DATE)
        for flag in (True, False)
    )
    assert comparable(drawn) == comparable(said)
    assert digest(said) != digest(unsaid)
    # ... and a current result is drawn without the note
    m.analyse()
    assert m.result.is_current
    current = cslope.plot.sheet_pdf(m.data, m.result.data, out_of_date=False, fit=False, summary_pages=False, date=DATE)
    assert comparable(m.plot(summary_pages=False, date=DATE)) == comparable(current)


def test_png_is_page_one_and_needs_its_dependencies(tmp_path):
    m = project.open(SHEETS).model("Synthetic sheet")
    if HAS_PNG:
        png = m.plot(tmp_path / "sheet.png", dpi=50)
        assert png.startswith(b"\x89PNG\r\n\x1a\n")
        assert (tmp_path / "sheet.png").read_bytes() == png
        assert m._repr_png_().startswith(b"\x89PNG")
        assert m.result._repr_png_().startswith(b"\x89PNG")
    else:
        with pytest.raises(ImportError, match="pip install pypdfium2 pillow"):
            m.plot(format="png")
        assert m._repr_png_() is None


@pytest.mark.skipif(not HAS_PNG, reason="a PNG needs pypdfium2 and Pillow (dependencies)")
def test_show_opens_the_sheet_as_a_png(monkeypatch):
    from cslope import plot as plotting

    opened = []
    monkeypatch.setattr(plotting, "_open_file", opened.append)
    m = project.open(SHEETS).model("Synthetic sheet")
    path = m.show(dpi=50)
    try:
        assert opened == [path] and path.endswith(".png")
        assert Path(path).read_bytes() == m.plot(format="png", dpi=50)
    finally:
        Path(path).unlink()
    # a result shows its own sheet
    path = m.result.show(dpi=50)
    try:
        assert opened[-1] == path and Path(path).read_bytes().startswith(b"\x89PNG")
    finally:
        Path(path).unlink()
    # in a notebook the sheet is shown under the cell, and no file is written
    shown = []
    fake = type(sys)("IPython")
    fake.get_ipython = lambda: type("Shell", (), {"kernel": object()})()
    fake.display = type(sys)("IPython.display")
    fake.display.Image = lambda data: ("image", data)
    fake.display.display = shown.append
    monkeypatch.setitem(sys.modules, "IPython", fake)
    monkeypatch.setitem(sys.modules, "IPython.display", fake.display)
    count = len(opened)
    assert m.show(dpi=50) is None and len(opened) == count
    assert shown == [("image", m.plot(format="png", dpi=50))]


def test_show_says_where_the_file_is_when_nothing_can_show_it(monkeypatch):
    from cslope import plot as plotting

    monkeypatch.setattr(plotting.sys, "platform", "linux")
    monkeypatch.setattr(plotting.shutil, "which", lambda name: None)
    with pytest.raises(RuntimeError, match=r"written to (\S+\.png), but there is no program to show it with \(xdg-open") as e:
        plotting._open_file("/tmp/sheet.png")
    assert "/tmp/sheet.png" in str(e.value)
    # a model without a result has nothing to show
    with pytest.raises(ValueError, match="no result"):
        new_model().show()


def test_format_and_arguments_are_checked(tmp_path):
    m = project.open(SHEETS).model("T-ACADS Simple")
    with pytest.raises(ValueError, match="format"):
        m.plot(format="svg")
    with pytest.raises(ValueError, match="Cannot tell the format"):
        m.plot(tmp_path / "sheet.svg")
    assert cslope.Model("Empty")._repr_png_() is None
    for dpi in (9, 1201, 0, -150, True, "150", None):
        for kind in ("pdf", "png"):
            with pytest.raises(ValueError, match="dpi is a number from 10 to 1200"):
                m.plot(format=kind, dpi=dpi)
    with pytest.raises(ValueError, match="dpi"):
        m.result.plot(tmp_path / "sheet.pdf", dpi=5)
    assert not (tmp_path / "sheet.pdf").exists()


def test_a_result_without_a_model_is_not_drawn():
    m = project.open(SHEETS).model("T-ACADS Simple")
    alone = cslope.Result(m.result.data)
    with pytest.raises(ValueError, match="has no model to draw it on"):
        alone.plot()
    assert alone._repr_png_() is None


def test_a_notebook_shows_nothing_when_the_sheet_cannot_be_drawn(monkeypatch):
    m = project.open(SHEETS).model("T-ACADS Simple")

    def fails(*args, **kwargs):
        raise RuntimeError("no drawing")

    monkeypatch.setattr(cslope.plot, "sheet_pdf", fails)
    with pytest.raises(RuntimeError, match="no drawing"):
        m.plot()
    assert m._repr_png_() is None
    assert m.result._repr_png_() is None


def sheet_input(m: cslope.Model) -> dict:
    """The drawing's input (``cslopeSheet.pdf``) of a model and its result."""
    return {"model": m.data, "result": m.result.data, "outOfDate": False, "fit": False, "date": DATE, "version": VERSION}


def test_input_nested_without_end_is_refused():
    m = project.open(SHEETS).model("T-ACADS Simple")
    holds_itself = copy.deepcopy(m.data)
    holds_itself["self"] = holds_itself
    with pytest.raises(ValueError, match="nested more than 200 levels"):
        cslope.plot.sheet_pdf(holds_itself, m.result.data)
    deep: list = []
    for _ in range(200_000):
        deep = [deep]
    with pytest.raises(ValueError, match="nested more than 200 levels"):
        cslope.plot.sheet_pdf(dict(m.data, deep=deep), m.result.data)
    in_a_tuple: tuple = ()
    for _ in range(1000):
        in_a_tuple = (in_a_tuple,)
    with pytest.raises(ValueError, match="nested more than 200 levels"):
        cslope.plot.sheet_pdf(m.data, dict(m.result.data, deep=in_a_tuple))
    # what a model nests is far from the limit, and 100 levels are drawn
    some: list = []
    for _ in range(100):
        some = [some]
    with_some = cslope.plot.sheet_pdf(dict(m.data, deep=some), m.result.data, date=DATE)
    assert comparable(with_some) == comparable(cslope.plot.sheet_pdf(m.data, m.result.data, date=DATE))


def test_a_proto_key_is_a_key_of_its_own():
    """A "__proto__" key in the input is a property like any other, as
    JSON.parse reads it: it does not become the object's prototype, through
    which the drawing would read its members as the object's."""
    m = project.open(SHEETS).model("T-ACADS Simple")
    plain = bytes(_native.sheet_pdf(sheet_input(m)))
    out_of_date = bytes(_native.sheet_pdf(dict(sheet_input(m), outOfDate=True)))
    assert digest(plain) != digest(out_of_date)
    doc = sheet_input(m)
    del doc["outOfDate"]
    assert comparable(bytes(_native.sheet_pdf(doc))) == comparable(plain)
    doc["__proto__"] = {"outOfDate": True, "fit": True, "titleLine": False}
    assert comparable(bytes(_native.sheet_pdf(doc))) == comparable(plain)
    # ... in the model too
    model = dict(m.data, __proto__={"name": "Another", "piezometricLine": None})
    model["materials"] = [dict(x, __proto__={"color": "#000000"}) for x in model["materials"]]
    assert comparable(bytes(_native.sheet_pdf(dict(sheet_input(m), model=model)))) == comparable(plain)


def narrow(m: cslope.Model) -> dict:
    """The input of a drawing that takes very long: the view locked on a
    centimetre of the model."""
    model = copy.deepcopy(m.data)
    model["resultViewSettings"]["viewLock"] = {"bottomLeft": [10.0, 5.0], "topRight": [10.01, 5.007]}
    return dict(sheet_input(m), model=model)


def test_a_drawing_that_takes_too_long_is_stopped():
    m = project.open(SHEETS).model("Synthetic sheet")
    start = time.monotonic()
    with pytest.raises(TimeoutError, match="did not finish in its time"):
        _native.sheet_pdf(narrow(m), 0.5)
    assert time.monotonic() - start < 30
    for timeout in (0, -1, float("nan")):
        with pytest.raises(ValueError, match="timeout"):
            _native.sheet_pdf(sheet_input(m), timeout)
    # the next drawing is whole
    assert comparable(m.plot(date=DATE)) == comparable(project.open(SHEETS).model("Synthetic sheet").plot(date=DATE))
    assert digest(cslope.plot.sheet_pdf(m.data, m.result.data, date=DATE, version=VERSION)) == json.loads(
        DIGESTS.read_text(encoding="utf-8")
    )[m.name]


INTERRUPTED = """
import copy, sys, time
from cslope import _native, project

m = project.open(sys.argv[1]).model("Synthetic sheet")
doc = {"model": copy.deepcopy(m.data), "result": m.result.data, "date": "2026-12-21"}
whole = len(_native.sheet_pdf(doc))
doc["model"]["resultViewSettings"]["viewLock"] = {"bottomLeft": [10.0, 5.0], "topRight": [10.01, 5.007]}
print("drawing", flush=True)
start = time.monotonic()
try:
    _native.sheet_pdf(doc)
    print("drawn")
except KeyboardInterrupt:
    print("interrupted after {:.1f} s".format(time.monotonic() - start))
doc["model"] = m.data
print("whole" if len(_native.sheet_pdf(doc)) == whole else "not whole")
"""


@pytest.mark.skipif(sys.platform == "win32", reason="no SIGINT can be sent to another process on Windows")
def test_ctrl_c_stops_a_drawing():
    """SIGINT during a drawing raises KeyboardInterrupt promptly (the
    drawing would take minutes), and the next drawing is whole. The
    runtime's interrupt handler is also what stops a drawing at its deadline
    (test_a_drawing_that_takes_too_long_is_stopped, on every platform)."""
    child = subprocess.Popen(
        [sys.executable, "-c", INTERRUPTED, str(SHEETS)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    try:
        assert child.stdout is not None
        assert child.stdout.readline().strip() == "drawing"
        time.sleep(1)
        sent = time.monotonic()
        child.send_signal(signal.SIGINT)
        out, err = child.communicate(timeout=60)
    finally:
        child.kill()
    assert time.monotonic() - sent < 30
    assert child.returncode == 0, err
    lines = out.split("\n")
    assert lines[0].startswith("interrupted after "), (out, err)
    assert lines[1] == "whole"


def test_a_drawing_out_of_memory_says_so():
    m = project.open(SHEETS).model("T-ACADS Simple")
    # (each of the lists is one more array in the drawing's memory: more than it may use)
    much = [[0.5] * 8] * 6_000_000
    with pytest.raises(MemoryError, match="ran out of memory"):
        cslope.plot.sheet_pdf(dict(m.data, much=much), m.result.data)
    # the next drawing is whole
    expected = json.loads(DIGESTS.read_text(encoding="utf-8"))[m.name]
    assert digest(cslope.plot.sheet_pdf(m.data, m.result.data, date=DATE, version=VERSION)) == expected


def test_a_call_from_a_deeper_frame_is_drawn():
    """The drawing's stack limit is measured from where the thread's runtime
    was made, by its first drawing: a later drawing from far deeper in the
    native stack still has its stack."""
    m = project.open(SHEETS).model("T-ACADS Simple")
    drawn: dict = {}

    def deeper(levels: int) -> bytes:
        if levels == 0:
            return m.plot(date=DATE)
        # (through a C function, so that each level takes native stack on every Python version)
        return list(map(deeper, [levels - 1]))[0]

    def all_of_them() -> None:
        # (a new thread: its own runtime, made by this first, shallow call)
        drawn["shallow"] = m.plot(date=DATE)
        drawn["deep"] = deeper(600)
        drawn["shallow again"] = m.plot(date=DATE)
        drawn["less deep"] = deeper(100)

    size = threading.stack_size(64 << 20)
    try:
        thread = threading.Thread(target=all_of_them)
        thread.start()
        thread.join()
    finally:
        threading.stack_size(size)
    assert sorted(drawn) == ["deep", "less deep", "shallow", "shallow again"]
    assert len({comparable(pdf) for pdf in drawn.values()}) == 1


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


def test_plot_refuses_a_format_that_contradicts_the_path(tmp_path):
    m = project.open(SHEETS).model("T-ACADS Simple")
    for name, kind in (("sheet.pdf", "png"), ("sheet.PNG", "pdf"), ("sheet.Pdf", ".png")):
        for plot in (m.plot, m.result.plot):
            with pytest.raises(ValueError, match="format {} contradicts the output's name".format(kind.lstrip("."))):
                plot(tmp_path / name, format=kind)
            assert not (tmp_path / name).exists()
    # the same format as the name, a name without an extension and one with another extension are taken
    assert m.plot(tmp_path / "sheet.PDF", format="pdf", summary_pages=False).startswith(b"%PDF-")
    assert m.plot(tmp_path / "sheet", format="pdf", summary_pages=False).startswith(b"%PDF-")
    assert m.result.plot(tmp_path / "sheet.out", format="pdf", summary_pages=False).startswith(b"%PDF-")
    for name in ("sheet.PDF", "sheet", "sheet.out"):
        assert (tmp_path / name).read_bytes().startswith(b"%PDF-")
    if HAS_PNG:
        assert m.plot(tmp_path / "sheet.bin", format="png").startswith(b"\x89PNG")
        assert m.plot(tmp_path / "sheet.png", format="PNG").startswith(b"\x89PNG")
        assert (tmp_path / "sheet.bin").read_bytes().startswith(b"\x89PNG")


def test_cslope_plot_refuses_an_unknown_format(tmp_path):
    code, _, err = run("plot", SHEETS, "-o", tmp_path / "sheet.svg")
    assert code == 2
    assert "Cannot tell the format" in err


def test_cslope_plot_refuses_a_format_that_contradicts_the_name(tmp_path):
    for name, kind in (("sheet.pdf", "png"), ("sheet.PNG", "pdf")):
        code, out, err = run("plot", SHEETS, "-o", tmp_path / name, "--format", kind)
        assert code == 2
        assert "--format {} contradicts the output's name".format(kind) in err
        assert out == "" and not (tmp_path / name).exists()
    # the format alone names the file; a name without an extension takes the format
    code, _, err = run("plot", SHEETS, "-o", tmp_path / "sheet", "--format", "pdf", "--no-summary")
    assert code == 0, err
    assert (tmp_path / "sheet").read_bytes().startswith(b"%PDF-")


def test_cslope_plot_refuses_model_for_a_document(tmp_path):
    doc = tmp_path / "slope.json"
    doc.write_text(json.dumps(new_model().definition), encoding="utf-8")
    code, out, err = run("plot", doc, "--model", "Section A", "-o", tmp_path / "slope.pdf")
    assert code == 2
    assert "--model is for a project file (.cslp)." in err
    assert out == "" and not (tmp_path / "slope.pdf").exists()


def test_a_png_is_refused_past_its_pixel_limit_with_the_dpi_that_fits(monkeypatch):
    plot_module = sys.modules["cslope.plot"]
    m = new_model()
    m.analyse()
    pdf = m.plot()
    # A4 at the highest dpi is within the limit
    assert 11.7 * 8.3 * 1200 * 1200 < plot_module.MAX_PNG_PIXELS
    monkeypatch.setattr(plot_module, "MAX_PNG_PIXELS", 1_000_000)
    with pytest.raises(ValueError, match=r"would have \d+ million pixels \(the most is 1 million\): use dpi (\d+) or less") as refused:
        plot_module.pdf_to_png(pdf, 300)
    fits = int(re.search(r"use dpi (\d+)", str(refused.value)).group(1))
    assert 10 < fits < 300
    assert plot_module.pdf_to_png(pdf, fits).startswith(b"\x89PNG")
    with pytest.raises(ValueError, match="million pixels"):
        plot_module.pdf_to_png(pdf, fits + 2)


def test_cslope_prints_a_models_name_without_control_characters(tmp_path):
    p = cslope.Project()
    m = p.add_model("Section\x1b[2J A\r\nrm\t-rf")
    m.exterior = [(0, 0), (0, 15), (15, 15), (35, 5), (50, 5), (50, 0)]
    m.add_material("Clay", c=5, phi=30, gamma=19, gamma_sat=20)
    m.search_limits(entry=(5, 15), exit=(35, 45))
    m.options.iterations = 500
    m.options.refined_iterations = 0
    p.save(tmp_path / "named.cslp")
    code, out, err = run("plot", tmp_path / "named.cslp", "-o", tmp_path / "sheet.pdf", "--no-summary")
    assert code == 0, err
    assert out == "{}\tSection[2J Arm-rf\n".format(tmp_path / "sheet.pdf")
    code, out, err = run("analyse", tmp_path / "named.cslp")
    assert code == 0, err
    assert "\x1b" not in out and "\r" not in out


def test_a_long_chain_of_parameters_is_drawn_in_a_thread_with_a_small_stack(tmp_path):
    """#270: a chain of parameters, each the next one plus 1, was resolved
    by a function calling itself; in a thread with less stack than the
    drawing's own limit the process ended with a segmentation fault (from
    500 parameters on, measured with the bundle before the change; 2 000
    here). In a child process, so that a crash fails this test only."""
    script = tmp_path / "chain.py"
    script.write_text(
        """
import sys, threading
import cslope

p = cslope.Project.open(sys.argv[1])
m = p.models[0]
n = 2000
m.data["parameters"] = [
    {"id": "p%d" % i, "name": "p%d" % i, "expression": "1" if i == n - 1 else "p%d + 1" % (i + 1)} for i in range(n)
]
out = {}

def draw():
    try:
        out["pdf"] = m.plot()
    except Exception as e:  # reported below
        out["error"] = repr(e)

threading.stack_size(256 * 1024)
t = threading.Thread(target=draw)
t.start()
t.join()
print(out.get("error") or out["pdf"][:5].decode("ascii"))
""",
        encoding="utf-8",
    )
    done = subprocess.run([sys.executable, str(script), str(SHEETS)], capture_output=True, text=True, timeout=300)
    assert done.returncode == 0, "exit code {}: {}".format(done.returncode, done.stderr[-400:])
    assert done.stdout.strip() == "%PDF-"


def test_the_time_limit_stops_a_drawing_inside_the_division_into_regions():
    """#269: 800 mutually crossing material boundaries take most of a minute
    to divide into regions, as one step of the drawing; the time limit acts
    inside that step."""
    m = project.open(SHEETS).model("Synthetic sheet")
    model = copy.deepcopy(m.data)
    n = 800
    # from the left edge (0, 0..5) to the right edge (30, 5..0): every pair crosses
    model["materialBoundaries"] = [
        {"id": "b%d" % i, "coordinates": [[0.0, 0.01 + 4.9 * i / n], [30.0, 4.91 - 4.9 * i / n]]} for i in range(n)
    ]
    start = time.monotonic()
    with pytest.raises(TimeoutError, match="did not finish in its time"):
        _native.sheet_pdf(dict(sheet_input(m), model=model), 1.0)
    assert time.monotonic() - start < 15
    # the next drawing is whole
    assert comparable(m.plot(date=DATE)) == comparable(project.open(SHEETS).model("Synthetic sheet").plot(date=DATE))
