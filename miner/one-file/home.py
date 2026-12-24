"""The miner on a person's own computer: Windows with an NVIDIA card, a Mac with an Apple chip, or a fast processor.

    python PROGRAM            start it, or show the page of the one that runs
    python PROGRAM check      set it up and test the computer, then stop. Makes no wallet and asks for nothing
    python PROGRAM leave      take no new customers, finish the open jobs and get the stake back
    python PROGRAM newkey     put the mining key aside, so that the next start makes another one

It runs in the window it was started in and ends with it. The page is http://127.0.0.1:18475, for this computer only.
vLLM needs Linux, so the model runs on PyTorch directly, one customer at a time. How well graphics chips agree with the
auditors was measured on one card only. So every computer has to pass a check first that repeats its work on the processor, as an
auditor does. Where that fails the graphics chip is not used. The check runs again after an update of the system or the driver.
"""

import ctypes
import hashlib
import html
import json
import os
import platform
import shutil
import signal
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import miner_panel
import one_miner
import runner
from runner import Problem, read_json, tail, write_json

HERE = Path(__file__).resolve().parent
PAGE_PORTS = range(18475, 18485)
MIN_RAM_GB, MIN_FREE_GB, MIN_CARD_MIB = 7.5, 15, 5500
#: Below this a customer waits minutes for an answer.
MIN_SPEED = 8
#: Longer prompts need more memory than a small computer has. Customers see this limit.
MAX_CONTEXT = 8192
#: PyTorch for Windows with NVIDIA support is not on PyPI. The same version as in requirements-windows.txt.
CUDA_INDEX = "https://download.pytorch.org/whl/"


def cuda_build(card):
    """The PyTorch build for a card. The newer one has dropped cards before the GTX 16 series, the older one lacks the RTX 50 series."""
    driver, generation = int(card["driver"].split(".")[0]), card.get("generation") or 0
    if generation >= 7.5 and driver >= 580:
        return "cu130"
    if 0 < generation < 9 and driver >= 560:
        return "cu126"
    if not generation:
        raise Problem("the NVIDIA driver does not say what card this is. Update it with the NVIDIA app, then start again")
    raise Problem("the NVIDIA driver is %s, this needs %d or newer. Update it with the NVIDIA app, then start again" % (card["driver"], 580 if generation >= 9 else 560))


def cards():
    """What runner.gpus() says, with the generation of each card (its "compute capability")."""
    found = runner.gpus()
    if found:
        r = subprocess.run(["nvidia-smi", "--query-gpu=compute_cap", "--format=csv,noheader"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=20)
        for card, text in zip(found, r.stdout.split()):
            card["generation"] = float(text) if text.replace(".", "", 1).isdigit() else None
    return found


def memory_gb():
    if runner.WINDOWS:

        class Status(ctypes.Structure):
            _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [(n, ctypes.c_ulonglong) for n in ("total", "free", "pageTotal", "pageFree", "virtualTotal", "virtualFree", "extended")]

        s = Status(length=ctypes.sizeof(Status))
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
        return s.total / 1e9
    if sys.platform == "darwin":
        return int(subprocess.run(["sysctl", "-n", "hw.memsize"], stdout=subprocess.PIPE, check=True).stdout) / 1e9
    return os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1e9


def stay_awake():
    """Keeps the computer from falling asleep while this process runs. A closed laptop sleeps all the same."""
    if runner.WINDOWS:
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000001)  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED, for the life of this thread
    elif sys.platform == "darwin":
        subprocess.Popen(["caffeinate", "-ims", "-w", str(os.getpid())], stdin=subprocess.DEVNULL)


def judge(about):
    """The devices worth trying, best first. Raises Problem when this computer cannot work at all."""
    system, chip = about["os"], about["machine"].lower()
    if system == "Darwin":
        if chip != "arm64":
            raise Problem("this Mac has an Intel processor. The miner needs an Apple chip (M1 or newer)")
        if int(about["osVersion"].split(".")[0]) < 14:
            raise Problem("this Mac runs macOS %s. The miner needs macOS 14 or newer" % about["osVersion"])
        devices = ["mps", "cpu"]
    elif system == "Windows":
        if chip not in ("amd64", "x86_64"):
            raise Problem("this computer has a %s processor. The miner needs an Intel or AMD one" % about["machine"])
        card = about["gpus"][0] if about["gpus"] else None  # with several cards PyTorch takes the first
        devices = ["cpu"]
        if card and card["memoryMiB"] >= MIN_CARD_MIB:
            about["cuda"] = cuda_build(card)
            devices = ["cuda", "cpu"]
    else:
        raise Problem("this is for Windows and Mac. On Linux use the other file, see the miner guide on the website")
    if about["memoryGB"] < MIN_RAM_GB:
        raise Problem("this computer has %.0f GB of memory, this needs 8 GB or more" % about["memoryGB"])
    if about["freeDiskGB"] < MIN_FREE_GB and not about["installed"]:
        raise Problem("only %d GB of disk space is free, this needs %d GB" % (about["freeDiskGB"], MIN_FREE_GB))
    return devices


class HomeMiner(one_miner.Miner):
    runtime = "transformers"

    def __init__(self, folder):
        super().__init__(folder)
        # What the finished steps depend on. After a change they are done again.
        found = [(g["name"], g["driver"]) for g in runner.gpus()]
        for step, now in (("install", [self.requirements(), found]), ("trial", [platform.platform(), found, self.requirements()])):
            mark = hashlib.sha256(repr(now).encode()).hexdigest()
            if self.state.setdefault("marks", {}).get(step) != mark:
                self.state["marks"][step] = mark
                for later in ("machine", step):
                    self.state["steps"].pop(later, None)
        self.save()

    def requirements(self):
        return (HERE / ("requirements-windows.txt" if runner.WINDOWS else "requirements-macos.txt")).read_text(encoding="utf-8")

    def machine(self):
        about = {
            "os": platform.system(), "osVersion": platform.mac_ver()[0] or platform.version(), "machine": platform.machine(), "cpus": os.cpu_count(), "gpus": cards(),
            "memoryGB": round(memory_gb(), 1), "freeDiskGB": round(shutil.disk_usage(str(self.folder)).free / 1e9, 1), "installed": bool(self.state["steps"].get("models", {}).get("ok")),
        }
        self.log("machine", repr(about))
        self.state["machine"] = about
        self.state["devices"] = self.rehearsal.get("devices", ["cpu"]) if self.rehearsal else judge(about)
        return about

    def install(self):
        if self.rehearsal:
            return {}
        uv = self.folder / "tools" / ("uv.exe" if runner.WINDOWS else "uv")
        env = {
            "UV_CACHE_DIR": str(self.folder / "cache"), "UV_PYTHON_INSTALL_DIR": str(self.folder / "python"), "UV_NO_CONFIG": "1", "UV_NO_PROGRESS": "1", "UV_HTTP_TIMEOUT": "120",
            "PYTHONPATH": "", "VIRTUAL_ENV": "", "UV_DEFAULT_INDEX": "https://pypi.org/simple",
        }
        pip = [uv, "pip", "install", "--python", self.python, "--only-binary", ":all:"]
        lines, commands = self.requirements().splitlines(), []
        if "cuda" in self.state["devices"]:
            torch = next(x for x in lines if x.startswith("torch=="))
            lines.remove(torch)
            commands.append((pip + ["--no-deps", "--default-index", CUDA_INDEX + self.state["machine"]["cuda"], "%s+%s" % (torch, self.state["machine"]["cuda"])], "PyTorch for NVIDIA cards, about 3 GB"))
        wanted = self.folder / "requirements.txt"
        wanted.write_text("\n".join(lines) + "\n", encoding="utf-8")
        commands.append((pip + ["-r", wanted], "the other parts"))
        for command, what in commands:
            self.log("install", "PROGRESS: downloading " + what)
            try:
                self.run("install", command, env)
            except Problem:
                self.log("install", "PROGRESS: trying the download again")
                self.run("install", command, env)
        shutil.rmtree(str(self.folder / "cache"), ignore_errors=True)
        self.run("install", [self.python, "-c", "import torch, transformers; print(torch.__version__, transformers.__version__, torch.cuda.is_available(), torch.backends.mps.is_available())"], self.python_env())
        return {}

    def python_env(self):
        return {**super().python_env(), "PYTHONUTF8": "1", "PYTORCH_ENABLE_MPS_FALLBACK": "1"}

    def options(self):
        return {"device": self.state.get("device", "cpu"), "max_context": MAX_CONTEXT}

    def runtime_env(self):
        return {"MAX_CONCURRENT_TURNS": "1", "TRANSFORMERS_OPTIONS": json.dumps(self.options())}

    def trial(self):
        """Serves a few prompts on each device until one is fast enough and passes an auditor's check on the processor."""
        found = []
        for device in self.state["devices"]:
            self.state["device"], report_file = device, self.folder / ("trial-%s.json" % device)
            self.log("trial", "PROGRESS: " + {"cuda": "testing the graphics card", "mps": "testing the Apple graphics chip", "cpu": "testing the processor"}[device])
            if report_file.exists():
                report_file.unlink()
            try:
                self.run("trial", [
                    self.python, "-m", "infer_miner.cli", "doctor", self.spec(), "--data-dir", self.folder, "--options", json.dumps(self.options()), "--audit-on", "cpu",
                    "--turns", 5, "--max-tokens", 128, "--min-speed", (self.rehearsal or {}).get("minSpeed", MIN_SPEED), "--out", report_file,
                ], self.python_env())
                return {"device": device, "work": read_json(report_file)["work"]}
            except Problem as e:
                failed = {c["check"]: c["detail"] for c in (read_json(report_file) or {}).get("checks", []) if c["state"] == "fail"}
                found.append("%s: %s" % ({"cuda": "graphics card", "mps": "Apple graphics chip", "cpu": "processor"}[device], "; ".join("%s, %s" % (k, v[:160]) for k, v in failed.items()) or e.args[0]))
        raise Problem("the test was not passed. " + ". ".join(found))


# ---------------------------------------------------------------- the page in the browser

PAGE = """<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Miner</title>
<body style="max-width:640px;margin:32px auto;padding:0 16px;background:#fff;color:#111"><main id="m">%s</main>
<script>setInterval(async()=>{const m=document.getElementById("m");if(String(getSelection()))return;try{const r=await fetch("/part");if(r.ok)m.innerHTML=await r.text()}
catch{m.innerHTML='<p style="font:700 23px sans-serif;color:#b3261e">The miner is not running</p><p style="font:15px sans-serif">Start it again. It goes on where it was.</p>'}},4000)</script></body></html>"""


def part(folder):
    s = one_miner.status(folder)
    if s["key"]:
        s["key"] = str(Path(folder).parent / s["key"])
    return miner_panel.render(s, link=html.escape, end="You can close this page, but not the window in which the miner runs.")


def serve_page(folder):
    """The address of the page. Only this computer reaches it, it changes nothing, and it never holds the key."""

    class Page(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - the name is given
            # Another name in Host means that a website points its own name at this computer.
            known = self.headers.get("Host") == "127.0.0.1:%d" % self.server.server_port and self.path in ("/", "/part")
            body = (part(folder) if self.path == "/part" else PAGE % part(folder)) if known else "Not found"
            data = body.encode("utf-8")
            self.send_response(200 if known else 404)
            for name, value in (("Content-Type", "text/html; charset=utf-8"), ("Content-Length", str(len(data))), ("Cache-Control", "no-store"), ("X-Frame-Options", "DENY"), ("X-Content-Type-Options", "nosniff")):
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *_):
            pass

    class Server(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = not runner.WINDOWS  # there it would let two programs share the port

    for port in PAGE_PORTS:
        try:
            server = Server(("127.0.0.1", port), Page)
        except OSError:
            continue
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return "http://127.0.0.1:%d/" % port
    return None


def tell(folder, over):
    """Prints what changes into the window. A bare count of time is not a change."""
    shown = None
    while not over.is_set():
        s = one_miner.status(folder)
        s["lines"] = [x for x in s["lines"] if not x.startswith("About ")]
        if one_miner.plain(s) != shown:
            shown = one_miner.plain(s)
            print("\n" + shown, flush=True)
        over.wait(3)


# ---------------------------------------------------------------- starting


def main(folder, settings, argv):
    command = argv[0] if argv else "start"
    if len(argv) > 1 or command not in ("start", "check", "leave", "newkey"):
        print(__doc__)
        return 2
    folder = Path(folder).resolve()
    (folder / "logs").mkdir(parents=True, exist_ok=True)
    write_json(folder / "settings.json", dict(settings, home=True))
    if command == "newkey":
        print(one_miner.new_key(folder, settings))
        return 0
    if command == "leave":
        if not (folder / "key").exists():
            print("There is no miner on this computer.")
            return 1
        (folder / "leave").touch()
        if one_miner.owner_of(folder):
            print("Your stake belongs to your main wallet, so you leave on the website: %s/miner\nConnect that wallet there. Until the page of the miner says that you can stop it, keep it on: it finishes its open jobs." % settings["site"])
    lock = runner.take_lock(folder)
    if lock is None:
        print("The miner runs already, in another window." + (" It has been told to leave." if command == "leave" and not one_miner.owner_of(folder) else ""))
        address = read_json(folder / "page.json")
        if address and command != "check":
            webbrowser.open(address)
        return 0
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, lambda *_: sys.exit(0))  # the window was closed: end the model's process too
    if command == "start":
        try:
            one_miner.ask_owner(folder, settings)
        except KeyboardInterrupt:
            print("\nStopped.")
            return 0
    stay_awake()
    miner = HomeMiner(folder)
    over = threading.Event()
    if command != "check":
        address = serve_page(folder)
        write_json(folder / "page.json", address)
        print("Leave this window open. Closing it stops the miner." + (" Its page: " + address if address else ""), flush=True)
        if address:
            webbrowser.open(address)
    printer = threading.Thread(target=tell, args=(folder, over), daemon=True)
    printer.start()
    try:
        if command == "check":
            ready = miner.set_up()
        else:
            miner.work()  # comes back only when the setup failed
            ready = False
            over.wait(6)  # the page in the browser looks once more
    except KeyboardInterrupt:
        print("\nStopped. Start it again before long: a miner that is away can lose stake.")
        return 0
    finally:
        over.set()
        miner.halt()
        printer.join(5)
    if ready:
        trial = miner.state["steps"]["trial"]["data"]
        print("\nThis computer can mine: %s tokens per second on %s, and its work passes the check.\nIt does not say what you would earn. Miners are paid by customers only." % (trial["work"]["tokensPerSecond"], trial["device"]))
        return 0
    print("\n" + one_miner.plain(one_miner.status(folder)))
    print(tail(folder / "logs" / "trial.log", 1500) if miner.state.get("failedStep") == "trial" and command == "check" else "")
    return 1
