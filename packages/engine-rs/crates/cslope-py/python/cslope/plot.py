"""The result sheet as PDF or PNG: the slope, its materials, water, loads,
reinforcement and the result, drawn exactly as the app's PDF export
(Results › Export › PDF) draws it.

The drawing is the app's own code, run inside the extension (an embedded
JavaScript engine; no Node, no browser and no app needed). Use it through
``Model.plot`` and ``Result.plot``::

    import cslope
    p = cslope.Project.open("site.cslp")
    m = p.model("Section A")
    m.plot("section-a.pdf")               # the sheet as the project sets it up
    png = m.result.plot(format="png")     # bytes

A model of a project file is drawn with the project's sheet (paper, view,
layers, annotations); a model built in Python with the app's sheet for a new
model, fitted to the model (also when it was saved and opened again, while
its sheet keeps the view of the app's new model and the model reaches
outside it), and so is a model read from an analysis document
(``Model.from_definition``), which carries no sheet. The PDF has the summary
pages after the drawing unless ``summary_pages=False`` (or the sheet turned
them off); a PNG is the drawing only (page 1). Placed drawings (File › Place
drawing) are not drawn.

The drawing is bounded: Ctrl-C stops it (KeyboardInterrupt), it may use
256 MB (MemoryError past that; a sheet takes about 16 MB) and five minutes
(TimeoutError; a sheet takes a fraction of a second, but a view locked on a
few centimeters of a model can take without end), and its input may nest
200 levels (ValueError). Ctrl-C and the time limit act between the
drawing's steps: one step, the division of a model with hundreds of crossing
material boundaries into regions, can itself take most of a minute, and
runs to its end first. A PNG may have 200 million pixels (ValueError past
that, with the dpi that fits).
"""

from __future__ import annotations

import datetime
import io
import os
import shutil
import subprocess
import sys
import tempfile
from typing import TYPE_CHECKING, Any, Dict, Optional, Union

from . import _native  # type: ignore[attr-defined]

if TYPE_CHECKING:
    from .model import Model
    from .result import Result

__all__ = ["sheet_pdf", "pdf_to_png", "plot", "show"]

PathLike = Union[str, "os.PathLike[str]"]

#: The PNG's resolution by default (dots per inch).
DEFAULT_DPI = 150

_FORMATS = ("pdf", "png")

# The view lock of the app's sheet for a new model (DEFAULT_RESULT_VIEW_SETTINGS
# in packages/desktop/src/store/defaults.ts): the example a new project starts from.
_NEW_MODEL_LOCK = ([-1.0, -1.0], [26.0, 18.09090909090909])


def _fits_sheet(model: "Model") -> bool:
    """Whether the model is drawn fitted to the paper by default: one built
    in Python or read from an analysis document, or one whose sheet still has the app's view lock for a new
    model while its exterior reaches outside it (a project built in Python
    and saved)."""
    if model._fits_sheet:
        return True
    lock = (model.data.get("resultViewSettings") or {}).get("viewLock")
    if not lock or [list(lock.get("bottomLeft") or []), list(lock.get("topRight") or [])] != [list(p) for p in _NEW_MODEL_LOCK]:
        return False
    (x0, y0), (x1, y1) = _NEW_MODEL_LOCK
    return any(not (x0 <= x <= x1 and y0 <= y <= y1) for x, y in model.data.get("coordinates") or [])


def sheet_pdf(
    model: Dict[str, Any],
    result: Dict[str, Any],
    *,
    out_of_date: bool = False,
    fit: bool = False,
    summary_pages: Optional[bool] = None,
    title_line: Optional[bool] = None,
    date: Optional[str] = None,
    version: Optional[str] = None,
) -> bytes:
    """The PDF of a model's result sheet, from the dicts themselves: ``model``
    as ``Model.data`` (the app's model), ``result`` an ``AnalysisResult`` in
    the model's coordinates. ``fit`` ignores the sheet's view lock and fits
    the model to the paper, with the critical circle's center and its F label
    where the sheet draws them; ``date`` (ISO, default today) and ``version``
    are written on the summary pages."""
    if version is None:
        version = "Python {}".format(_native.__version__)
    doc: Dict[str, Any] = {
        "model": model,
        "result": result,
        "outOfDate": bool(out_of_date),
        "fit": bool(fit),
        "date": date or datetime.date.today().isoformat(),
        "version": version,
    }
    if summary_pages is not None:
        doc["summaryPages"] = bool(summary_pages)
    if title_line is not None:
        doc["titleLine"] = bool(title_line)
    return bytes(_native.sheet_pdf(doc))


#: The most pixels of a PNG: a large sheet at a high dpi (A0 at 1200 dpi is
#: 2 200 million pixels, 9 GB as a bitmap) would take the machine's memory.
#: A0 at 300 dpi is 139 million.
MAX_PNG_PIXELS = 200_000_000


def _check_dpi(dpi: Any) -> None:
    if not isinstance(dpi, (int, float)) or isinstance(dpi, bool) or not 10 <= dpi <= 1200:
        raise ValueError("dpi is a number from 10 to 1200, not {!r}".format(dpi))


def pdf_to_png(pdf: bytes, dpi: int = DEFAULT_DPI) -> bytes:
    """Page 1 of a PDF as PNG at ``dpi``, on white (with pypdfium2 and Pillow,
    which the package installs)."""
    try:
        import pypdfium2 as pdfium  # type: ignore[import-not-found,unused-ignore]
    except ImportError as e:
        raise ImportError("A PNG needs pypdfium2 and Pillow, which were not installed with cslope: pip install pypdfium2 pillow") from e
    _check_dpi(dpi)
    document = pdfium.PdfDocument(pdf)
    try:
        page = document[0]
        width, height = page.get_size()  # in points (1/72 in)
        pixels = (width * dpi / 72) * (height * dpi / 72)
        if pixels > MAX_PNG_PIXELS:
            fits = int(72 * (MAX_PNG_PIXELS / (width * height)) ** 0.5)
            raise ValueError(
                "A PNG of this sheet at {:g} dpi would have {:.0f} million pixels (the most is {:.0f} million): use dpi {} or less, or write a PDF.".format(
                    dpi, pixels / 1e6, MAX_PNG_PIXELS / 1e6, fits
                )
            )
        bitmap = page.render(scale=dpi / 72)
        image = bitmap.to_pil()
        buffer = io.BytesIO()
        image.save(buffer, format="PNG", dpi=(dpi, dpi))
        return buffer.getvalue()
    finally:
        document.close()


def _format(path: Optional[PathLike], format: Optional[str], option: str = "format") -> str:  # noqa: A002 - the API's word
    """The format to write: ``format``, else the path's extension, else PDF.
    A ``format`` that contradicts a path named .pdf or .png is refused
    (``option`` is the argument's name in the message: ``--format`` for the
    command); a path with another or no extension takes any format."""
    name = "" if path is None else os.fspath(path)
    ext = os.path.splitext(name)[1].lower().lstrip(".")
    if format is not None:
        f = str(format).lower().lstrip(".")
        if f not in _FORMATS:
            raise ValueError("format is 'pdf' or 'png', not {!r}".format(format))
        if ext in _FORMATS and ext != f:
            raise ValueError("{0} {1} contradicts the output's name, {2}: name a .{1} file or leave {0} out.".format(option, f, name))
        return f
    if ext in _FORMATS:
        return ext
    if ext:
        raise ValueError("Cannot tell the format of {!r}: name a .pdf or .png file, or give format".format(name))
    return "pdf"


def plot(
    model: "Model",
    result: Optional["Result"] = None,
    path: Optional[PathLike] = None,
    *,
    format: Optional[str] = None,  # noqa: A002 - the API's word
    summary_pages: Optional[bool] = None,
    title_line: Optional[bool] = None,
    fit: Optional[bool] = None,
    dpi: int = DEFAULT_DPI,
    date: Optional[str] = None,
) -> bytes:
    """The sheet of ``model`` with ``result`` (default: the model's result);
    see ``Model.plot``."""
    kind = _format(path, format)
    # (also for a PDF, which does not use it: a wrong value is not kept quiet)
    _check_dpi(dpi)
    if result is None:
        result = model.result
    if result is None:
        raise ValueError("Model {!r} has no result to draw: run model.analyse() first".format(model.name))
    model._need_ready("drawing its sheet")
    if fit is None:
        fit = _fits_sheet(model)
    pdf = sheet_pdf(
        model.data,
        result.data,
        out_of_date=not result.is_current,
        fit=fit,
        # (a PNG is page 1: the summary pages are not drawn for it)
        summary_pages=False if kind == "png" else summary_pages,
        title_line=title_line,
        date=date,
    )
    data = pdf_to_png(pdf, dpi) if kind == "png" else pdf
    if path is not None:
        with open(path, "wb") as f:
            f.write(data)
    return data


def repr_png(model: "Model", result: Optional["Result"] = None) -> Optional[bytes]:
    """The sheet as PNG for a notebook, or None (no result, or a sheet that
    cannot be drawn: a notebook's display must not raise)."""
    if (result is None and model.result is None) or not model._ready():
        return None
    try:
        return plot(model, result, format="png", dpi=96)
    except Exception:  # noqa: BLE001 - see above
        return None


def _in_notebook() -> bool:
    """Whether the code runs in a notebook's kernel (which shows images itself)."""
    ipython = sys.modules.get("IPython")
    if ipython is None:
        return False
    shell = ipython.get_ipython()
    return shell is not None and hasattr(shell, "kernel")


def _open_file(path: str) -> None:
    """Open ``path`` in the program the system shows such a file with."""
    if sys.platform == "win32":
        os.startfile(path)  # type: ignore[attr-defined,unused-ignore]  # noqa: S606 - a file written here
        return
    opener = "open" if sys.platform == "darwin" else "xdg-open"
    if shutil.which(opener) is None:
        raise RuntimeError("The sheet is written to {}, but there is no program to show it with ({} is not installed)".format(path, opener))
    subprocess.Popen([opener, path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)  # noqa: S603


def show(
    model: "Model",
    result: Optional["Result"] = None,
    *,
    title_line: Optional[bool] = None,
    fit: Optional[bool] = None,
    dpi: int = DEFAULT_DPI,
) -> Optional[str]:
    """Show the sheet of ``model`` with ``result`` in a window; see
    ``Model.show``."""
    png = plot(model, result, format="png", title_line=title_line, fit=fit, dpi=dpi)
    if _in_notebook():
        from IPython.display import Image, display  # type: ignore[import-not-found,unused-ignore]

        display(Image(data=png))
        return None
    # (kept: the program that shows it reads the file after this returns)
    handle, path = tempfile.mkstemp(prefix="cslope-", suffix=".png")
    with os.fdopen(handle, "wb") as f:
        f.write(png)
    _open_file(path)
    return path
