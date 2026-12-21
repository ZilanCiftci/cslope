"""Draw a model's result sheet as the app's PDF export draws it: the model,
its result and the sheet's title block and material table.

    python plot_sheet.py site.cslp
"""

import sys

import cslope

p = cslope.Project.open(sys.argv[1] if len(sys.argv) > 1 else "site.cslp")
m = p.active_model
if m.result is None:
    m.analyze()

m.plot("sheet.pdf")  # the drawing and the summary pages, as the app exports them
m.plot("drawing.pdf", summary_pages=False)  # the drawing alone

try:
    m.result.plot("sheet.png", dpi=150)  # page 1 as an image: pip install "cslope[plot]"
except ImportError as e:
    print(e)
print("wrote sheet.pdf, drawing.pdf")
