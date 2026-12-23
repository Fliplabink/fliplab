"""Shows the state of the test in a notebook, in short lines for a phone. Standard library and IPython only.

The cell ends at once and a thread of the kernel keeps the text fresh. So the kernel is never busy, and the cell can be run
again at any time, for example after the page was reloaded. The test does not depend on the kernel (see runner.py).
"""

import contextvars
import html
import itertools
import shutil
import threading
import time
from pathlib import Path

import runner

_runs = itertools.count(1)
_current = 0


def link(name):
    from IPython.display import FileLink

    # "download" makes the page save the file instead of opening it.
    return FileLink(name)._repr_html_().replace("<a ", "<a download ", 1)


def render(state, result_name):
    e = html.escape
    big = "font-size:22px;font-weight:700;line-height:1.3;margin:4px 0"
    if state["finished"]:
        colour = "#0a7d33" if state["passed"] else "#b3261e"
        lines = "\n".join(state["lines"])
        return (
            '<div style="max-width:100%%;font-family:sans-serif;font-size:15px">'
            '<div style="font-size:34px;font-weight:800;color:%s">%s</div>'
            "<p>1. Take a screenshot of the lines below.<br>2. Tap this file to save it, then send it to us:</p>"
            '<p style="font-size:20px;font-weight:700">%s</p>'
            "<p>3. Then destroy the machine where you rented it. It costs money until you do.</p>"
            '<div style="font-family:monospace;white-space:pre-wrap;word-break:normal;overflow-wrap:anywhere;font-size:12.5px;line-height:1.35">%s</div></div>'
        ) % (colour, state["headline"], link(result_name), e(lines))
    parts = ['<div style="max-width:100%%;font-family:sans-serif;font-size:15px"><div style="%s">%s</div>' % (big, e(state["headline"]))]
    if state["detail"]:
        parts.append("<div>%s</div>" % e(state["detail"][-400:]))
    parts += ['<div style="opacity:.75">%s</div>' % e(line) for line in state["lines"]]
    parts.append("<p>Last update %s UTC.<br>You can lock the phone or leave this page. If this time stands still, open the menu Run and choose Run All Cells. The test keeps its place.</p></div>" % time.strftime("%H:%M:%S", time.gmtime()))
    return "".join(parts)


def plain(state):
    return "\n".join([state["headline"]] + ([state["detail"]] if state["detail"] else []) + state["lines"])


def show(folder, result_name, seconds=5):
    """Starts or finds the test and shows it in the output of the current cell."""
    global _current
    from IPython.display import display, update_display

    folder = Path(folder)
    runner.start(folder)
    _current = mine = next(_runs)
    name = "gpu-test-%d-%d" % (int(time.time()), mine)

    def bundle():
        state = runner.status(folder)
        if state["finished"] and not Path(result_name).exists():
            shutil.copyfile(str(folder / "result.json"), result_name)
        return state["finished"] or not state["running"], {"text/html": render(state, result_name), "text/plain": plain(state)}

    over, data = bundle()
    display(data, raw=True, display_id=name)

    def keep_fresh():
        over = False
        while not over and _current == mine:
            time.sleep(seconds)
            over, data = bundle()
            update_display(data, raw=True, display_id=name)

    if not over:
        threading.Thread(target=contextvars.copy_context().run, args=(keep_fresh,), daemon=True).start()
