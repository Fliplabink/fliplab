"""Shows the miner in a notebook, in short lines for a phone. Standard library and IPython only. Works like ../gpu-test/panel.py:
the cell ends at once, a thread of the kernel keeps the text fresh, and the miner does not depend on either."""

import contextvars
import html
import itertools
import threading
import time
from pathlib import Path

import one_miner

_runs = itertools.count(1)
_current = 0
COLOURS = {"work": "#1f5fbf", "wait": "#a15c00", "good": "#0a7d33", "bad": "#b3261e"}
BOX = "font-family:monospace;font-size:15px;line-height:1.4;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;border:1px solid #999;border-radius:6px;padding:8px;margin:4px 0 10px"


def key_link(path):
    from IPython.display import FileLink

    return FileLink(path)._repr_html_().replace("<a ", "<a download ", 1)


def render(s, link=key_link, end="You can lock the phone or leave this page. If this time stands still, open the menu Run and choose Run All Cells."):
    """link: how the page shows the key file, given its path."""
    e = html.escape
    parts = ['<div style="max-width:100%%;font-family:sans-serif;font-size:15px;line-height:1.45"><div style="font-size:23px;font-weight:800;line-height:1.25;margin:4px 0;color:%s">%s</div>' % (COLOURS[s["tone"]], e(s["title"]))]
    number = 1
    if s["key"] and Path(s["key"]).exists():
        file = link(s["key"])
        if s["address"]:
            parts.append('<p><b>%d. First save your key.</b> %s Show it to nobody.%s</p><p style="font-size:19px;font-weight:700">%s</p>' % (number, "Copy this file to a second safe place, for example a USB stick." if s["home"] else "Tap this file and keep it safe.", "" if s["owner"] else " Without it, stake and earnings are lost when the machine is gone.", file))
            number += 1
    if s["link"]:
        parts.append('<p><b>Open this page and connect your main wallet:</b></p><p style="font-size:19px;font-weight:700;overflow-wrap:anywhere"><a href="%s" target="_blank" rel="noopener">%s</a></p>' % (e(s["link"]), e(s["link"])))
    if s["address"]:
        parts.append("<p><b>%d. Send this:</b></p>" % number)
        parts += ['<div style="font-size:19px;font-weight:700">%s</div>' % e(x) for x in s["send"]]
        parts.append('<p style="margin-bottom:0">to this address, on Robinhood Chain:</p><div style="%s">%s</div>' % (BOX, e(s["address"])))
    parts += ["<div>%s</div>" % e(x) for x in s["lines"]]
    if s["key"] and Path(s["key"]).exists() and not s["address"]:
        parts.append('<p>The file of the mining key, for another machine: %s Show it to nobody.</p>' % file if s["owner"] else '<p>Your key file, if you have not saved it yet: %s</p>' % file)
    parts.append('<p style="opacity:.75">Last look %s UTC. %s</p></div>' % (time.strftime("%H:%M:%S", time.gmtime()), e(end)))
    return "".join(parts)


def show(folder, seconds=5):
    global _current
    from IPython.display import display, update_display

    _current = mine = next(_runs)
    name = "one-miner-%d-%d" % (int(time.time()), mine)

    def bundle():
        s = one_miner.status(folder)
        return s["running"], {"text/html": render(s), "text/plain": one_miner.plain(s)}

    running, data = bundle()
    display(data, raw=True, display_id=name)

    def keep_fresh():
        running = True
        while running and _current == mine:
            time.sleep(seconds)
            running, data = bundle()
            update_display(data, raw=True, display_id=name)

    if running:
        threading.Thread(target=contextvars.copy_context().run, args=(keep_fresh,), daemon=True).start()


def run(folder, settings):
    folder = Path(folder)
    one_miner.ask_owner(folder, settings, read=input)
    one_miner.start(folder, settings)
    show(folder)


def leave(folder):
    folder = Path(folder)
    if not (folder / "settings.json").exists():
        print("There is no miner next to this notebook.")
        return
    if one_miner.owner_of(folder):
        print("Your stake belongs to your main wallet, so you leave on the website: %s/miner" % one_miner.read_json(folder / "settings.json")["site"])
    (folder / "leave").touch()
    one_miner.start(folder)
    show(folder)
