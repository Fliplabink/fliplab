"""Runs the GPU test as a background process and keeps its state on disk. Standard library only, Python 3.8 or newer.

    runner.py start DIR   start the test in the background, unless it runs or has finished; returns at once
    runner.py watch DIR   show progress until it ends (stopping this does not stop the test)
    runner.py work DIR    the test itself, in the foreground

DIR/state.json holds the progress, DIR/logs the output of each step, DIR/result.json the result. The process that works
holds a lock on DIR/lock, so there is never a second one. After a crash or reboot, `start` continues at the open step.
"""

import datetime
import hashlib
import json
import math
import os
import platform
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import zipfile
from pathlib import Path

WINDOWS = os.name == "nt"
if WINDOWS:
    import msvcrt
else:
    import fcntl

HERE = Path(__file__).resolve().parent
SOURCES = HERE.parent  # sdk-py/, miner-node/ and gpu-test/ side by side

# The published vLLM wheels are built for CUDA 13.0, which needs this NVIDIA driver or a newer one.
MIN_DRIVER = 580
MIN_GPU_MIB = 7500
MIN_FREE_GB = 24
UV_URL = "https://files.pythonhosted.org/packages/82/2e/71128f4d8235d7d82560f0c9ab305f26880a2122e4402f464dff7aae14f1/uv-0.14.0-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl"
UV_SHA256 = "db600d1278ae358b79cad74f956e1e147a9d234303dbf67c2749bb9f0446bb66"

# (key, what the person reads, expected minutes, time limit in minutes)
STEPS = [
    ("machine", "checking the machine", 0.2, 2),
    ("install", "installing software", 2, 22),
    ("models", "downloading two models", 2, 15),
    ("small", "measuring the small model", 4, 15),
    ("large", "measuring the larger model", 4, 15),
    ("report", "writing the result", 0.1, 1),
]
MAX_STARTS = 5
ERROR_CHARS = 12000


class Problem(Exception):
    """A finding with a plain explanation."""


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def write_json(path, value):
    path = Path(path)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value, indent=1, ensure_ascii=False) + "\n")
    os.replace(str(tmp), str(path))


def tail(path, chars=ERROR_CHARS):
    try:
        data = Path(path).read_bytes()
    except OSError:
        return ""
    text = data[-4 * chars:].decode("utf-8", "replace").replace("\r", "\n")[-chars:]
    return re.sub(r"((?:ip|addr|host)=\W?|://)\d+\.\d+\.\d+\.\d+", r"\1(address)", text)  # the machine's own addresses are nobody's business


def take_lock(folder):
    """An open file that holds the lock, or None when another process has it. The lock ends with the process."""
    handle = open(str(Path(folder) / "lock"), "a")
    try:
        if WINDOWS:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


#: Popen arguments that put a program and everything it starts into a group of its own.
OWN_GROUP = {"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)} if WINDOWS else {"start_new_session": True}


def end_group(pid):
    """Ends a program that was started with OWN_GROUP, and what it left behind."""
    if WINDOWS:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def command_line(pid):
    """The command line of a running program, empty when there is none."""
    if Path("/proc/self/cmdline").exists():
        try:
            return Path("/proc/%d/cmdline" % pid).read_bytes().decode("utf-8", "replace")
        except OSError:
            return ""
    ask = ["powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_Process -Filter 'ProcessId=%d').CommandLine" % pid] if WINDOWS else ["ps", "-ww", "-p", str(pid), "-o", "command="]
    try:
        return subprocess.run(ask, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=30).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def is_running(folder):
    handle = take_lock(folder)
    if handle is None:
        return True
    handle.close()
    return False


def start(folder):
    """Starts the work unless it runs or is finished. Returns what was found: running, finished, started or gave up."""
    folder = Path(folder)
    (folder / "logs").mkdir(parents=True, exist_ok=True)
    if is_running(folder):
        return "running"
    state = read_json(folder / "state.json", {})
    if state.get("finished"):
        return "finished"
    if state.get("starts", 0) >= MAX_STARTS:
        return "gave up"
    # A child of a child in its own session: closing the page, the kernel or the terminal does not reach it.
    code = "import subprocess,sys;subprocess.Popen(sys.argv[2:],stdin=subprocess.DEVNULL,stdout=open(sys.argv[1],'a'),stderr=subprocess.STDOUT,start_new_session=True)"
    subprocess.run([sys.executable, "-c", code, str(folder / "logs" / "runner.log"), sys.executable, str(HERE / "runner.py"), "work", str(folder)], check=True)
    for _ in range(50):
        if is_running(folder) or read_json(folder / "state.json", {}).get("finished"):
            break
        time.sleep(0.1)
    return "started"


# ---------------------------------------------------------------- what the person sees


def status(folder):
    """{headline, detail, lines, finished, passed}: short lines for a narrow screen."""
    folder = Path(folder)
    state = read_json(folder / "state.json", {})
    if state.get("finished"):
        result = read_json(folder / "result.json", {})
        return {"finished": True, "passed": result.get("passed", False), "headline": "PASSED" if result.get("passed") else "FAILED", "detail": "", "lines": result.get("summary", [])}
    running = is_running(folder)
    done = state.get("steps", {})
    index = next((i for i, s in enumerate(STEPS) if s[0] not in done), len(STEPS) - 1)
    key, what, expected, _ = STEPS[index]
    spent = max(0.0, time.time() - state.get("stepStarted", time.time())) / 60 if running else 0.0
    left = max(1, int(math.ceil(max(0.0, expected - spent) + sum(s[2] for s in STEPS[index + 1:]))))
    lines = ["Step %d done: %s%s" % (i + 1, STEPS[i][1], "" if done[STEPS[i][0]]["ok"] else " (problem)") for i in range(index)]
    if running:
        detail = progress(folder, key)
        if spent > expected + 2:
            detail = (detail + ". " if detail else "") + "Slower than expected, still working"
        headline = "Step %d of %d: %s (about %d minute%s left)" % (index + 1, len(STEPS), what, left, "" if left == 1 else "s")
    elif state.get("starts", 0) >= MAX_STARTS:
        headline, detail = "Stopped %d times. Please send a screenshot." % MAX_STARTS, tail(folder / "logs" / "runner.log", 400)
    else:
        headline, detail = "Stopped before the end. Run it again to continue.", ""
    return {"finished": False, "passed": None, "running": running, "headline": headline, "detail": detail, "lines": lines}


def progress(folder, key):
    found = re.findall(r"^PROGRESS: (.*)$", tail(Path(folder) / "logs" / (key + ".log"), 100000), re.M)
    return found[-1].strip() if found else ""


def watch(folder):
    shown = None
    while True:
        s = status(folder)
        text = s["headline"] + ("\n  " + s["detail"] if s["detail"] else "")
        if text != shown:
            print(text, flush=True)
            shown = text
        if s["finished"]:
            print("\n".join(s["lines"]))
            print("\nPlease send back this file:\n  %s" % (Path(folder) / "result.json"))
            return 0 if s["passed"] else 1
        if not s["running"]:
            return 1
        time.sleep(2)


# ---------------------------------------------------------------- the work


def gpus():
    """[{name, memoryMiB, usedMiB, driver}], empty without an NVIDIA driver."""
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,memory.used,driver_version", "--format=csv,noheader,nounits"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return []
    rows = [[c.strip() for c in line.split(",")] for line in r.stdout.splitlines()]
    return [{"name": c[0], "memoryMiB": int(c[1]), "usedMiB": int(c[2]), "driver": c[3]} for c in rows if len(c) == 4 and c[1].isdigit() and c[2].isdigit()]


class MemoryWatch(threading.Thread):
    """Highest GPU memory use while a step runs."""

    def __init__(self):
        super().__init__(daemon=True)
        self.peak = None
        self.over = threading.Event()

    def run(self):
        while not self.over.is_set():
            used = [g["usedMiB"] for g in gpus()]
            if used:
                self.peak = max([self.peak or 0] + used)
            elif self.peak is None:
                return
            self.over.wait(1)


class Test:
    def __init__(self, folder):
        self.folder = Path(folder).resolve()
        self.logs = self.folder / "logs"
        self.config = json.loads((SOURCES / "miner-node/src/infer_miner/data/sources.json").read_text())
        # Rehearsal on a machine without a GPU: these replace the installation and the models. Nobody sets them on a GPU.
        self.rehearsal = json.loads(os.environ.get("GPU_TEST_REHEARSAL", "null"))
        self.python = Path(self.rehearsal["python"]) if self.rehearsal else self.folder / "venv" / ("Scripts/python.exe" if WINDOWS else "bin/python")
        self.models = (self.rehearsal or {}).get("models") or self.config
        self.state = read_json(self.folder / "state.json", {}) or {}
        self.state.setdefault("startedAt", now())
        self.state.setdefault("steps", {})
        self.state["starts"] = self.state.get("starts", 0) + 1
        self.end_leftover()
        self.save()

    def save(self):
        write_json(self.folder / "state.json", self.state)

    def end_leftover(self):
        """A command that outlived a crash of this program would keep the graphics card's memory."""
        pid = self.state.pop("command", None)
        if pid and str(self.folder) in command_line(pid):
            end_group(pid)

    def log(self, key, text):
        with open(str(self.logs / (key + ".log")), "a") as f:
            f.write(text.rstrip("\n") + "\n")

    def run(self, key, command, env=None):
        """Runs a command into the log of the step, within the time limit of the step."""
        self.log(key, "$ " + " ".join(map(str, command)))
        seconds = max(1.0, self.deadline - time.time())
        with open(str(self.logs / (key + ".log")), "a") as out:
            p = subprocess.Popen([str(c) for c in command], stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, env={**os.environ, **(env or {})}, cwd=str(self.folder), **OWN_GROUP)
            self.state["command"] = p.pid
            self.save()
            try:
                code = p.wait(seconds)
            except subprocess.TimeoutExpired:
                code = None
            finally:
                end_group(p.pid)
                p.wait()
                self.state.pop("command", None)
        if code is None:
            raise Problem("took longer than the time limit and was stopped")
        if code:
            raise Problem("the command ended with code %d" % code)

    def fetch(self, key, url, to, sha256=None, size=None, label=""):
        """Downloads one file, continuing a partial one, and checks it."""
        to = Path(to)
        to.parent.mkdir(parents=True, exist_ok=True)
        part = to.with_name(to.name + ".part")
        for attempt in range(6):
            try:
                have = part.stat().st_size if part.exists() else 0
                request = urllib.request.Request(url, headers={"User-Agent": "gpu-test", **({"Range": "bytes=%d-" % have} if have else {})})
                with urllib.request.urlopen(request, timeout=60) as r, open(str(part), "ab" if have and r.status == 206 else "wb") as f:
                    shown = 0
                    while True:
                        if time.time() > self.deadline:
                            raise Problem("the download is too slow and was stopped")
                        block = r.read(1 << 20)
                        if not block:
                            break
                        f.write(block)
                        if size and time.time() - shown > 3:
                            shown = time.time()
                            self.log(key, "PROGRESS: %s %d%%" % (label, 100 * f.tell() // size))
                digest = hashlib.sha256()
                with open(str(part), "rb") as f:
                    for block in iter(lambda: f.read(1 << 20), b""):
                        digest.update(block)
                if sha256 and digest.hexdigest() != sha256:
                    part.unlink()
                    raise OSError("the downloaded file is damaged")
                os.replace(str(part), str(to))
                return
            except OSError as e:
                self.log(key, "%s: %s: %s (try %d)" % (url, type(e).__name__, e, attempt + 1))
                if getattr(e, "code", None) == 416:  # nothing left to continue
                    part.unlink()
                last = e
                time.sleep(min(20, 2 ** attempt))
        raise Problem("download failed: %s" % last)

    # Each step returns what belongs in the result.

    def machine(self):
        found = gpus()
        free = shutil.disk_usage(str(self.folder)).free / 1e9
        about = {"gpus": found, "freeDiskGB": round(free, 1), "system": platform.platform(), "machine": platform.machine(), "cpus": os.cpu_count(), "python": sys.version.split()[0]}
        try:
            about["memoryGB"] = round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 1e9, 1)
        except (AttributeError, ValueError, OSError):  # Windows has no sysconf
            pass
        self.log("machine", json.dumps(about))
        self.state["machine"] = about
        if self.rehearsal:
            return about
        if found or shutil.which("nvidia-smi"):
            try:
                self.run("machine", ["nvidia-smi"])
            except (Problem, OSError):
                pass
        if platform.machine() != "x86_64":
            raise Problem("this machine has a %s processor, this needs x86_64" % platform.machine())
        if not found:
            raise Problem("no NVIDIA graphics card found on this machine")
        if int(found[0]["driver"].split(".")[0]) < MIN_DRIVER:
            raise Problem("the NVIDIA driver is %s, this needs %d or newer. Rent a machine with CUDA 13.0 or higher" % (found[0]["driver"], MIN_DRIVER))
        if found[0]["memoryMiB"] < MIN_GPU_MIB:
            raise Problem("the graphics card has %d MiB of memory, this needs 8 GB or more" % found[0]["memoryMiB"])
        if free < MIN_FREE_GB:
            raise Problem("only %d GB of disk space is free, this needs %d GB" % (free, MIN_FREE_GB))
        return about

    def install(self):
        if self.rehearsal:
            self.log("install", "rehearsal: uses " + str(self.python))
        else:
            uv = self.folder / "tools" / "uv"
            if not uv.exists():
                self.log("install", "PROGRESS: fetching the installer")
                wheel = self.folder / "tools" / "uv.whl"
                self.fetch("install", UV_URL, wheel, UV_SHA256)
                with zipfile.ZipFile(str(wheel)) as z:
                    name = next(n for n in z.namelist() if n.endswith("/scripts/uv"))
                    uv.write_bytes(z.read(name))
                uv.chmod(0o755)
                wheel.unlink()
            # Everything stays in the test's own folder, and the image's own Python packages are not used.
            env = {
                "UV_CACHE_DIR": str(self.folder / "cache"), "UV_PYTHON_INSTALL_DIR": str(self.folder / "python"), "UV_NO_CONFIG": "1", "UV_NO_PROGRESS": "1", "UV_HTTP_TIMEOUT": "120",
                "PYTHONPATH": "", "VIRTUAL_ENV": "", "UV_DEFAULT_INDEX": "https://pypi.org/simple",
            }
            self.log("install", "PROGRESS: preparing Python")
            for version in ("3.12", "3.11"):
                try:
                    self.run("install", [uv, "venv", "--clear", "--no-project", "--python", version, self.folder / "venv"], env)
                    break
                except Problem:
                    if version == "3.11":
                        raise
            self.log("install", "PROGRESS: downloading vLLM, about 4 GB")
            command = [uv, "pip", "install", "--python", self.python, "--only-binary", ":all:", "-r", HERE / "requirements.txt"]
            try:
                self.run("install", command, env)
            except Problem:
                self.log("install", "PROGRESS: trying the download again")
                self.run("install", command, env)
            shutil.rmtree(str(self.folder / "cache"), ignore_errors=True)
        self.log("install", "PROGRESS: checking the installation")
        self.child("install", "versions")
        return read_json(self.folder / "versions.json")

    def child(self, key, *command, **how):
        paths = [SOURCES / "sdk-py" / "src", SOURCES / "miner-node" / "src"]
        env = {"PYTHONPATH": os.pathsep.join(map(str, paths)), "PYTHONUNBUFFERED": "1", "PYTHONNOUSERSITE": "1", "VLLM_NO_USAGE_STATS": "1", "DO_NOT_TRACK": "1", "HF_HUB_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1", "VLLM_CONFIGURE_LOGGING": "1"}
        if how.get("eager"):
            env["GPU_TEST_OPTIONS"] = '{"enforce_eager": true}'
        if self.rehearsal:
            env.update(self.rehearsal.get("env", {}))
        self.run(key, [self.python, HERE / "gpu_test.py", *command], env)

    def model_dir(self, i):
        m = self.models[i]
        return Path(m["path"]) if "path" in m else self.folder / "models" / m["modelId"]

    def fetch_models(self):
        for i, m in enumerate(self.models):
            for f in m.get("files", []):
                to = self.model_dir(i) / f["name"]
                if not to.exists():
                    self.log("models", "PROGRESS: model %d of %d" % (i + 1, len(self.models)))
                    self.fetch("models", "https://huggingface.co/%s/resolve/%s/%s" % (m["repo"], m["revision"], f["name"]), to, f.get("sha256"), f.get("size"), "model %d of %d," % (i + 1, len(self.models)))
        return [{k: m[k] for k in ("modelId", "modelHash", "repo", "revision") if k in m} for m in self.models]

    def measured(self, key, *command, **how):
        watch_memory = MemoryWatch()
        watch_memory.start()
        out = self.folder / (key + ".json")
        try:
            self.child(key, *command, out, **how)
        except Problem as e:
            partial = read_json(out)
            if partial:
                self.state.setdefault("partial", {})[key] = partial
            raise e
        finally:
            watch_memory.over.set()
            watch_memory.join(25)
        # The driver needs a moment to hand memory back after a process has ended.
        after = None
        for _ in range(10):
            after = max([g["usedMiB"] for g in gpus()] or [0]) or None
            before = max([g["usedMiB"] for g in (self.state.get("machine") or {}).get("gpus", [])] or [0])
            if after is None or after <= before + 300:
                break
            time.sleep(1)
        return dict(read_json(out), gpuPeakMiB=watch_memory.peak, gpuAfterMiB=after)

    def model(self, i, key):
        command = ("measure", self.model_dir(i), self.models[i]["modelId"])
        first = self.state.get("eager")
        try:
            r = self.measured(key, *command, eager=bool(first))
        except Problem as e:
            if first or self.rehearsal:
                raise
            # vLLM's compiled mode is the part that depends most on the machine. The slower plain mode still answers everything else.
            self.state["eager"] = {"step": key, "problem": str(e.args[0]), "log": tail(self.logs / (key + ".log"))}
            self.save()
            self.log(key, "PROGRESS: trying again in the plain mode")
            r = self.measured(key, *command, eager=True)
        if not r.get("complete"):
            raise Problem("not every answer has its proofs", r)
        worst = {k: r["sameMachine"][k]["max"] for k in ("exponentPlusSignMismatches", "mantissaMean", "mantissaMedian")}
        # Far above what honest work showed so far (9, 3.1, 2) and far below another model (30, 11, 8).
        if any(worst[k] is None or worst[k] > most for k, most in (("exponentPlusSignMismatches", 20), ("mantissaMean", 7), ("mantissaMedian", 5))):
            raise Problem("the proofs do not match a second run on this machine: %s" % list(worst.values()), r)
        return r

    def report(self):
        steps = self.state["steps"]
        passed = all(steps.get(k, {}).get("ok") for k, _, _, _ in STEPS[:-1])
        result = {
            "format": 1, "passed": passed, "rehearsal": bool(self.rehearsal), "startedAt": self.state["startedAt"], "finishedAt": now(), "starts": self.state["starts"], "machine": self.state.get("machine"),
            "steps": steps, "partial": self.state.get("partial", {}), "eager": self.state.get("eager"),
            "logs": {k: tail(self.logs / (k + ".log"), 60000 if not steps.get(k, {}).get("ok") else 20000) for k, _, _, _ in STEPS[:-1]},
            "runnerLog": tail(self.logs / "runner.log"),
        }
        result["summary"] = summary(result)
        write_json(self.folder / "result.json", result)
        return {}

    def work(self):
        actions = {"machine": self.machine, "install": self.install, "models": self.fetch_models, "small": lambda: self.model(0, "small"), "large": lambda: self.model(1, "large"), "report": self.report}
        needs = {"install": ["machine"], "models": ["install"], "small": ["install", "models"], "large": ["install", "models"]}
        for key, _, _, limit in STEPS:
            if key in self.state["steps"]:
                continue
            missing = [n for n in needs.get(key, []) if not self.state["steps"][n]["ok"]]
            self.state["stepStarted"] = begin = time.time()
            self.deadline = begin + limit * 60
            self.save()
            entry = {"ok": False}
            if missing:
                entry["skipped"] = "an earlier step failed: " + ", ".join(missing)
            else:
                try:
                    entry.update(ok=True, data=actions[key]())
                except Exception as e:  # noqa: BLE001 - whatever goes wrong is what we want to read
                    entry.update(ok=False, problem=str(e.args[0]) if isinstance(e, Problem) else "%s: %s" % (type(e).__name__, e), log=tail(self.logs / (key + ".log")))
                    if isinstance(e, Problem) and len(e.args) > 1:
                        entry["data"] = e.args[1]
                    if not isinstance(e, Problem):
                        entry["trace"] = traceback.format_exc()
            entry["seconds"] = round(time.time() - begin, 1)
            self.state["steps"][key] = entry
            self.save()
        self.state["finished"] = True
        self.save()


def summary(result):
    """What fits on one or two phone screenshots and is enough for a first diagnosis."""
    steps, out = result["steps"], []
    if result["rehearsal"]:
        out.append("REHEARSAL WITHOUT A GPU: not a measurement")
    machine = result.get("machine") or {}
    for g in machine.get("gpus", []):
        out += ["GPU: " + g["name"], "Memory %d MiB, driver %s" % (g["memoryMiB"], g["driver"])]
    versions = (steps.get("install") or {}).get("data") or {}
    if versions:
        out.append("vLLM %s, torch %s" % (versions.get("vllm"), versions.get("torch")))
    if result.get("eager"):
        out.append("Plain mode: the compiled mode failed (%s)" % result["eager"]["problem"])
    for key in ("small", "large"):
        r = (steps.get(key) or {}).get("data") or {}
        if not r:
            continue
        out += ["", r["modelId"], " load: %s s" % r.get("loadSeconds")]
        out += [" %d at once: %s tokens/s" % (x["atOnce"], x["tokensPerSecond"]) for x in r["load"]]
        out += [" %d at once, no proofs: %s" % (x["atOnce"], x["tokensPerSecond"]) for x in r.get("withoutFingerprints", [])]
        if r.get("sameMachine"):
            s = r["sameMachine"]
            out.append(" proofs %d, worst error %s / %s / %s" % ((s["chunks"],) + tuple(s[k]["max"] if s[k]["max"] is None else round(s[k]["max"], 2) for k in ("exponentPlusSignMismatches", "mantissaMean", "mantissaMedian"))))
        out.append(" GPU memory: peak %s, after %s MiB" % (r.get("gpuPeakMiB"), r.get("gpuAfterMiB")))
    out.append("")
    out.append("Minutes: " + ", ".join("%s %.1f" % (k, steps[k]["seconds"] / 60) for k, _, _, _ in STEPS[:-1] if k in steps and not steps[k].get("skipped")))
    first = next((k for k, _, _, _ in STEPS[:-1] if k in steps and not steps[k]["ok"]), None)
    if first:
        entry = steps[first]
        out += ["PROBLEM in step %d (%s):" % ([s[0] for s in STEPS].index(first) + 1, first), str(entry.get("problem") or entry.get("skipped"))]
        if not entry.get("data"):  # else the numbers above are the finding, not the log
            out += key_lines(entry.get("trace") or entry.get("log") or "")
    return out


def key_lines(text, most=14):
    """The lines of a log that name the error, else its end."""
    lines = [re.sub(r"\x1b\[[0-9;]*m", "", line).strip() for line in text.splitlines()]
    lines = [re.sub(r"^\([^)]*pid=\d+\) ?([A-Z]+ [\d-]+ [\d:]+ \[[^\]]*\] ?)?", "", line) for line in lines if line and not line.startswith("PROGRESS:")]
    named = list(dict.fromkeys(line[:300] for line in lines if re.search(r"^[\w.]*(Error|Exception|Exit)\b.*:|out of memory|^error|No space left", line)))
    return named[-6:] or [line[:200] for line in lines[-most:]]


def main(argv):
    if len(argv) != 3 or argv[1] not in ("start", "watch", "work"):
        print(__doc__)
        return 2
    folder = Path(argv[2]).resolve()
    if argv[1] == "start":
        print(start(folder))
        return 0
    if argv[1] == "watch":
        return watch(folder)
    (folder / "logs").mkdir(parents=True, exist_ok=True)
    lock = take_lock(folder)
    if lock is None:
        print("already running")
        return 0
    if not read_json(folder / "state.json", {}).get("finished"):
        Test(folder).work()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
