"""Runs a miner on a rented machine as a background process that sets itself up. Standard library only, Python 3.8 or newer.

    one_miner.py start DIR   start it in the background, unless it runs; returns at once
    one_miner.py watch DIR   show how it is (stopping this does not stop the miner)
    one_miner.py work DIR    the work itself, in the foreground

DIR/settings.json comes from the notebook. DIR/state.json says how far it is, DIR/key is the miner's wallet, DIR/data the
journal of its work. The installation, the downloads and the lock are those of the GPU test (../gpu-test/runner.py).
A file DIR/leave asks the miner to stop taking work and to get its stake back.
"""

import json
import os
import re
import signal
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "gpu-test"))
import runner  # noqa: E402
from runner import Problem, read_json, tail, write_json  # noqa: E402

MODEL = "Qwen2.5-1.5B-Instruct"
#: What the miner asks from its customers, in US dollars for a million tokens. Converted at the token's price of the moment.
USD_IN, USD_OUT = 0.02, 0.08
TURNS_AT_ONCE = 16
PORT = 18474
#: Registering took 400,000 gas in the rehearsal, 0.000008 ETH at Robinhood Chain's usual 0.02 gwei. The rest pays for signs of life and
#: settling work: about 25 days without customers, fewer with many.
ETH_ASK, ETH_LEAST = 10**14, 2 * 10**13
#: (key, what the person reads, expected minutes, time limit in minutes)
SETUP = [
    ("machine", "checking the machine", 0.2, 2),
    ("install", "installing software", 2, 25),
    ("models", "downloading the model", 1, 20),
    ("trial", "testing the graphics card", 4, 20),
]
#: The same steps on a person's own computer. See home.py.
HOME_SETUP = [
    ("machine", "checking the computer", 0.2, 2),
    ("install", "installing software", 5, 90),
    ("models", "downloading the model", 5, 180),
    ("trial", "testing the computer", 5, 40),
]
STAY_ON = "Keep the computer on, awake and online: a miner that is away when a customer or a check needs it can lose stake."
REPRICE_AFTER, REPRICE_FACTOR = 6 * 3600, 1.5
MAX_LOG = 20_000_000
KEY = re.compile(r"\b0x[0-9a-fA-F]{64}\b")


def key_text(address, key):
    return (
        "THE KEY OF YOUR MINER. Keep this file safe and show it to nobody.\n\n"
        "Whoever has this key owns the stake and the earnings of this miner. If the computer it runs on is lost and\n"
        "you do not have this file, they are lost for good. Nobody can bring them back.\n\n"
        "Address: %s\nKey: %s\n\n"
        "To go on with this miner on another machine, put this file next to the notebook, or into the miner's folder, before you start it.\n"
        "To take the stake and earnings out later, import the key into your wallet app as a new account.\n" % (address, key)
    )


def start(folder, settings=None):
    folder = Path(folder)
    (folder / "logs").mkdir(parents=True, exist_ok=True)
    if settings:
        write_json(folder / "settings.json", settings)
    if runner.is_running(folder):
        return "running"
    code = "import subprocess,sys;subprocess.Popen(sys.argv[2:],stdin=subprocess.DEVNULL,stdout=open(sys.argv[1],'a'),stderr=subprocess.STDOUT,start_new_session=True)"
    subprocess.run([sys.executable, "-c", code, str(folder / "logs" / "runner.log"), sys.executable, str(HERE / "one_miner.py"), "work", str(folder)], check=True)
    for _ in range(50):
        if runner.is_running(folder):
            break
        time.sleep(0.1)
    return "started"


class Miner(runner.Test):
    def __init__(self, folder):
        super().__init__(folder)
        self.settings = read_json(self.folder / "settings.json")
        if not self.settings:
            raise SystemExit("settings.json is missing. Run the notebook again")
        self.server = self.settings["server"]
        self.models = [m for m in self.models if m["modelId"] == MODEL]
        self.key_file = self.folder / "key"
        self.deployment_file = self.folder / "deployment.json"
        self.process = None
        self.started = self.next_start = self.looked = self.asked = 0.0
        self.failures = 0
        self.market = {}

    def show(self, phase, note="", **facts):
        """What the page shows. `phase` is one of those in status()."""
        before = (self.state.get("phase"), self.state.get("note"))
        self.state.update(phase=phase, note=note, at=time.time(), **facts)
        if before != (phase, note):
            self.log("miner-steps", "%s %s %s" % (runner.now(), phase, note))
        self.save()

    # ---------------------------------------------------------------- setting up, before any money is involved

    def set_up(self):
        actions = {"machine": self.machine, "install": self.install, "models": self.fetch_models, "trial": self.trial}
        for key, _, _, limit in HOME_SETUP if self.settings.get("home") else SETUP:
            if self.state["steps"].get(key, {}).get("ok"):
                continue
            begin = time.time()
            self.deadline = begin + limit * 60
            self.state["stepStarted"] = begin
            self.show("setup", key)
            entry = {"ok": False}
            try:
                entry.update(ok=True, data=actions[key]())
            except Exception as e:  # noqa: BLE001 - whatever goes wrong is what we want to read
                entry["problem"] = str(e.args[0]) if isinstance(e, Problem) else "%s: %s" % (type(e).__name__, e)
            entry["seconds"] = round(time.time() - begin, 1)
            self.state["steps"][key] = entry
            if not entry["ok"]:
                self.show("failed", entry["problem"], failedStep=key, failedLines=runner.key_lines(tail(self.logs / (key + ".log"))))
                return False
            self.save()
        return True

    def python_env(self):
        env = {k: v for k, v in os.environ.items() if k not in ("PYTHONHOME", "VIRTUAL_ENV")}
        env.update(
            PYTHONPATH=os.pathsep.join(str(runner.SOURCES / p / "src") for p in ("sdk-py", "miner-node")), PYTHONUNBUFFERED="1", PYTHONNOUSERSITE="1",
            VLLM_NO_USAGE_STATS="1", DO_NOT_TRACK="1", HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
        )
        env.update((self.rehearsal or {}).get("env", {}))
        return env

    runtime = "vllm"

    def spec(self):
        return "%s=%s@%s" % (MODEL, self.model_dir(0), self.runtime)

    def runtime_env(self):
        return {"MAX_CONCURRENT_TURNS": str(TURNS_AT_ONCE), "VLLM_OPTIONS": json.dumps(self.options())}

    def options(self):
        return {**({"enforce_eager": True} if self.state.get("eager") else {}), **(self.rehearsal or {}).get("options", {})}

    def trial(self):
        """Serves a few prompts and checks the proofs as an auditor would. No money is asked for before this has worked."""
        for eager in (False, True):
            self.state["eager"] = eager
            self.log("trial", "PROGRESS: loading the model" if not eager else "PROGRESS: trying again in the plain mode")
            try:
                self.run("trial", [self.python, "-m", "infer_miner.cli", "doctor", self.spec(), "--data-dir", self.folder, "--options", json.dumps(self.options())], self.python_env())
                return {"eager": eager}
            except Problem:
                if self.rehearsal and "would pass an audit" in tail(self.logs / "trial.log"):
                    return {"eager": eager}  # without a graphics card the check always ends with that finding
                if eager or time.time() > self.deadline - 120:
                    raise Problem("the graphics card did not pass the test")

    # ---------------------------------------------------------------- the wallet

    def tool(self, command):
        env = {**self.python_env(), "CHAIN_ID": "4663", "RPC_URL": self.settings["rpc"], "DEPLOYMENTS_JSON": str(self.deployment_file)}
        r = subprocess.run([str(self.python), str(HERE / "tool.py"), command, str(self.key_file)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, env=env, timeout=200)
        try:
            answer = json.loads(r.stdout.strip().splitlines()[-1])
        except (IndexError, ValueError):
            raise Problem("the wallet tool gave no answer")
        if "error" in answer:
            raise Problem(answer["error"])
        return answer

    def wallet(self):
        """The key: the one in the folder, else one the person put next to the notebook, else a new one. Always with a copy to save."""
        name = self.settings["name"] + "-KEY"
        if not self.key_file.exists():
            found = {k.lower() for f in self.folder.parent.glob(name + "*.txt") for k in KEY.findall(f.read_text(errors="replace"))}
            if len(found) > 1:
                raise Problem("there are several key files with different keys next to the notebook. Leave only the right one there")
            if found:
                new = self.key_file.with_name("key.new")
                with open(os.open(str(new), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                    f.write(found.pop() + "\n")
                os.replace(str(new), str(self.key_file))
        address = self.tool("key")["address"]
        copy = self.folder.parent / (name + ".txt")
        if not copy.exists():
            with open(os.open(str(copy), os.O_WRONLY | os.O_CREAT, 0o600), "w") as f:
                f.write(key_text(address, self.key_file.read_text().strip()))
        self.state.update(address=address, keyFile=copy.name)
        self.save()

    # ---------------------------------------------------------------- the marketplace

    def get(self, path):
        request = urllib.request.Request(self.server + path, headers={"User-Agent": "one-file-miner"})
        with urllib.request.urlopen(request, timeout=20) as r:
            return json.loads(r.read(1_000_000))

    def ask_market(self, every=300):
        """Is it open, where are its contracts, what is the token worth? The contracts are fixed for good once they are known."""
        if self.market and time.time() - self.asked < every:
            return
        health = self.get("/health")
        self.asked = time.time()
        if health.get("state") == "live" and not self.deployment_file.exists():
            deployment = self.get("/deployment.json")
            if deployment.get("chainId") != 4663 or "MinerRegistry" not in deployment.get("contracts", {}):
                raise Problem("the marketplace gave contracts that cannot be used")
            write_json(self.deployment_file, deployment)
        price = (health.get("tokenUsd") or {}).get("price")
        self.market = {"live": health.get("state") == "live", "usd": price if isinstance(price, (int, float)) and price > 0 else self.market.get("usd")}

    # ---------------------------------------------------------------- the miner itself

    def running(self):
        return self.process is not None and self.process.poll() is None

    def launch(self):
        usd = self.market.get("usd")
        if not usd:
            raise Problem("the price of the token is not known yet")
        env = {
            **self.python_env(), "CHAIN_ID": "4663", "RPC_URL": self.settings["rpc"], "DEPLOYMENTS_JSON": str(self.deployment_file), "EVIDENCE_URL": self.server + "/s/evidence",
            "GATEWAY_URL": self.server + "/s/gateway", "RELAY_URL": self.server, "HOST": "127.0.0.1", "PORT": str(PORT), "DATA_DIR": str(self.folder / "data"),
            "MINER_PRIVATE_KEY": self.key_file.read_text().strip(), "MODELS": self.spec(),
            "PRICE_INPUT_PER_M": str(int(USD_IN / usd * 1e6) * 10**12), "PRICE_OUTPUT_PER_M": str(int(USD_OUT / usd * 1e6) * 10**12), "HEARTBEAT_SECONDS": "21600", **self.runtime_env(),
        }
        for name in ("PUBLIC_ENDPOINT", "MINER_STAKE", "CAPACITY_GN", "RPC_FALLBACK_URL", "START_BLOCK"):
            env.pop(name, None)
        self.log("miner", "--- start %s" % runner.now())
        with open(str(self.logs / "miner.log"), "a") as out:
            # The folder is named so that end_leftover() recognises the process after a crash of this one.
            self.process = subprocess.Popen([str(self.python), "-X", "folder=" + str(self.folder), "-m", "infer_miner.cli", "run"], stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, env=env, cwd=str(self.folder), **runner.OWN_GROUP)
        self.started = time.time()
        self.state.update(command=self.process.pid, pricedAt=usd)
        self.save()

    def halt(self):
        if self.process is None:
            return
        try:
            self.process.send_signal(signal.CTRL_BREAK_EVENT if runner.WINDOWS else signal.SIGTERM)
            self.process.wait(45)
        except (OSError, subprocess.TimeoutExpired):
            pass
        runner.end_group(self.process.pid)
        self.process.wait()
        self.process = None
        self.state.pop("command", None)
        self.save()

    def health(self):
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open("http://127.0.0.1:%d/health" % PORT, timeout=5) as r:
                return json.loads(r.read())
        except (OSError, ValueError):
            return None

    def served(self):
        """Turns, words made and jobs paid out, from the miner's own journal."""
        for path in (self.folder / "data").glob("journal-*.sqlite"):
            try:
                db = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=5)
                try:
                    turns, tokens = db.execute("SELECT COUNT(*), COALESCE(SUM(output_tokens), 0) FROM turns").fetchone()
                    return {"turns": turns, "tokens": tokens, "unpaid": db.execute("SELECT COUNT(*) FROM works WHERE status NOT IN ('Refunded', 'Cancelled') AND withdrawn = 0").fetchone()[0]}
                finally:
                    db.close()
            except sqlite3.Error:
                pass
        return {"turns": 0, "tokens": 0, "unpaid": 0}

    def keep_running(self, phase):
        """Starts the miner, or starts it again after it ended."""
        if self.running():
            usd, priced = self.market.get("usd"), self.state.get("pricedAt")
            if phase == "live" and usd and priced and time.time() - self.started > REPRICE_AFTER and not 1 / REPRICE_FACTOR < usd / priced < REPRICE_FACTOR:
                self.halt()
                return self.launch()
            h = self.health()
            if h and h.get("relay"):
                self.failures = 0
                return self.show(phase, served=self.served(), problems=sorted(h.get("problems", {})))
            return self.show("starting" if phase == "live" else phase, "connecting" if h else "loading", served=self.served())
        if self.process is not None:
            self.halt()
            self.failures += 1
            self.next_start = time.time() + min(300, 5 * 2**self.failures)
            errors = [line for line in runner.key_lines(tail(self.logs / "miner.log", 6000)) if line]
            self.state["lastError"] = errors[-1][:300] if errors else ""
        if time.time() >= self.next_start:
            self.launch()
            self.show("starting", "loading")
        else:
            self.show("starting", "again")

    def turn(self):
        """Looks at everything once and does what is due. Returns the seconds until the next look."""
        self.ask_market(300 if self.market.get("live") else 20)
        if not self.deployment_file.exists():
            self.show("closed")
            return 10
        waiting = self.state.get("phase") in ("funds", "closed", "leaving", "left")
        if waiting or not self.state.get("facts") or time.time() - self.looked > 120:
            self.state["facts"] = self.tool("look")
            self.looked = time.time()
        f = self.state["facts"]
        leave = (self.folder / "leave").exists()
        if f["state"] == "Ejected":
            self.halt()
            self.show("ejected")
            return 600
        if f["state"] == "None" and leave:
            self.halt()
            self.show("left")
            return 600
        if f["state"] == "None" and not self.running() and (int(f["tokens"]) < int(f["needStake"]) or int(f["eth"]) < ETH_LEAST):
            self.show("funds")
            return 10
        if f["state"] == "Active" and leave:
            self.tool("leave")
            self.looked = 0
            return 1
        if f["state"] == "Unstaking":
            if f["openWork"] == 0 and f["openDisputes"] == 0:
                self.halt()
                if f["now"] >= f["withdrawableAt"]:
                    self.tool("withdraw")
                    (self.folder / "leave").touch()
                    self.looked = 0
                    self.state["facts"] = None
                    return 1
                self.show("leaving", "free")
                return 60
            self.keep_running("leaving")
            return 30
        self.keep_running("live")
        return 5

    def work(self):
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        try:
            # After a problem on this machine a new start tries that step again.
            if not self.set_up():
                return
            pause = 1
            while True:
                try:
                    if not self.state.get("address"):
                        self.wallet()
                    pause = self.turn()
                    self.state.pop("trouble", None)
                except (Problem, OSError, ValueError, subprocess.SubprocessError) as e:
                    pause = 20
                    self.state["trouble"] = str(e.args[0]) if isinstance(e, Problem) else "no connection (%s)" % type(e).__name__
                    self.log("miner-steps", "%s %s" % (runner.now(), self.state["trouble"]))
                self.state["at"] = time.time()
                self.save()
                for name in ("miner.log", "miner-steps.log"):
                    log = self.logs / name
                    if log.exists() and log.stat().st_size > MAX_LOG:
                        end = tail(log, 100_000)
                        log.write_text(end)
                time.sleep(pause)
        finally:
            self.halt()


# ---------------------------------------------------------------- what the person sees


def amount(units, digits=6):
    """A token amount a person can type, never rounded down."""
    scale = 10 ** (18 - digits)
    whole = -(-int(units) // scale)
    text = "%d.%0*d" % (whole // 10**digits, digits, whole % 10**digits)
    return text.rstrip("0").rstrip(".")


def status(folder):
    """{title, tone, lines, address, send, key, running}: short lines for a narrow screen. Tone: work, wait, good or bad."""
    folder = Path(folder)
    state, settings = read_json(folder / "state.json", {}), read_json(folder / "settings.json", {})
    running, phase, facts = runner.is_running(folder), state.get("phase", "setup"), state.get("facts") or {}
    symbol, site = settings.get("symbol", ""), settings.get("site", "")
    home = settings.get("home", False)
    again = "Start it again" if home else "Open the menu Run and choose Run All Cells"
    s = {"home": home, "running": running, "address": None, "send": [], "key": state.get("keyFile"), "tone": "work", "lines": []}
    if phase == "setup":
        done = state.get("steps", {})
        index = next((i for i, x in enumerate(SETUP) if not done.get(x[0], {}).get("ok")), len(SETUP) - 1)
        key, what, expected, _ = (HOME_SETUP if home else SETUP)[index]
        spent = max(0.0, time.time() - state.get("stepStarted", time.time())) / 60
        left = max(1, round(max(0.0, expected - spent) + sum(x[2] for x in (HOME_SETUP if home else SETUP)[index + 1:])))
        s["title"] = "Step %d of %d: %s" % (index + 1, len(SETUP), what)
        s["lines"] = [runner.progress(folder, key), "About %d minute%s left. You do not need to do anything." % (left, "" if left == 1 else "s")]
    elif phase == "failed":
        s.update(tone="bad", title="It did not work on this computer" if home else "This machine did not work")
        s["lines"] = [state.get("note", ""), (("The miner is stopped, so that it does not hand in wrong work. Your stake is still there, but questions about finished work go unanswered: undo the last change to this computer, or put your key file on another one, today." if state.get("address") else "You have paid nothing. No stake was asked for.") if home else "You have paid nothing to the marketplace. Send us a screenshot, then rent another machine or run this again.")] + state.get("failedLines", [])[-4:]
    elif phase == "closed":
        s.update(tone="wait", title="This machine is ready. The marketplace is not open yet", lines=["It goes on by itself when the marketplace opens." + ("" if home else " The machine costs money while it waits.")])
    elif phase == "funds":
        need, have, eth = int(facts["needStake"]), int(facts["tokens"]), int(facts["eth"])
        s.update(tone="wait", title="Your turn: fund the miner", address=state["address"])
        if have < need:
            s["send"].append("%s %s" % (amount(need - have, 2), symbol))
        if eth < ETH_LEAST:
            s["send"].append("%s ETH" % amount(ETH_ASK - eth))
        s["lines"] = ["Both on Robinhood Chain. It goes on by itself within a minute after they arrive.", "The %s is your stake. You get it back when you leave, after a waiting time of 10 days. A miner that cheats loses all of it." % symbol]
    elif phase == "starting":
        s["title"] = {"again": "Starting again in a moment", "connecting": "Almost ready: connecting"}.get(state.get("note"), "Starting the miner")
        s["lines"] = ["This takes 2 to 4 minutes."] + (["Last problem: " + state["lastError"]] if state.get("lastError") else [])
    elif phase == "live":
        s.update(tone="good", title="LIVE: your miner takes customers")
        n = state.get("served") or {}
        s["lines"] = ["Answers given: %d" % n.get("turns", 0), "Jobs not paid out yet: %d" % n.get("unpaid", 0), "In the miner's wallet: %s %s and %s ETH" % (amount(facts.get("tokens", 0), 2), symbol, amount(facts.get("eth", 0)))]
        if int(facts.get("eth", ETH_LEAST)) < ETH_LEAST // 2:
            s.update(address=state["address"], send=["%s ETH" % amount(ETH_ASK)])
            s["lines"].append("The miner is running out of ETH for fees. Please send a little more on Robinhood Chain.")
        s["lines"] += ["Problem right now: " + p for p in state.get("problems", [])]
        s["lines"].append("Pay for a job arrives about a week after the job ends. " + (STAY_ON if home else "Keep the machine rented: without it the miner earns nothing, and customers it has accepted are let down."))
    elif phase in ("leaving", "left"):
        date = time.strftime("%d %B %Y, %H:%M UTC", time.gmtime(facts.get("withdrawableAt", 0)))
        if phase == "left":
            s.update(tone="good", title="The miner has left", lines=["Everything is in the miner's wallet: %s %s and %s ETH." % (amount(facts.get("tokens", 0), 2), symbol, amount(facts.get("eth", 0))), "Import the key from your key file into your wallet app to use it. " + ("Then you can delete the miner's folder, but keep the key file." if home else "Then you can destroy this machine.")])
        elif state.get("note") == "free":
            s.update(tone="good", title="You can switch the miner off now" if home else "You can destroy this machine now", lines=["All jobs are finished and paid.", "Your stake is free on %s. Import the key from your key file into your wallet app, open %s/miner and take it out there." % (date, site)])
        else:
            s.update(tone="wait", title="Leaving: keep this computer on" if home else "Leaving: keep this machine rented", lines=["It takes no new customers. %d finished jobs are still being settled, which takes about a week." % facts.get("openWork", 0), "If you %s before that," % ("switch the miner off" if home else "destroy the machine") + " you can lose this pay and even the stake.", "Your stake is free on %s." % date])
    elif phase == "ejected":
        s.update(tone="bad", title="This miner was removed from the marketplace", lines=["A check found wrong work, and the stake is gone. Please send us a screenshot."])
    if state.get("trouble"):
        s["lines"].append("Waiting: " + state["trouble"])
    if not running and phase not in ("failed",):
        s.update(tone="bad", title="The miner is not running")
        s["lines"].insert(0, again + ". It goes on where it was.")
    s["lines"] = [x for x in s["lines"] if x]
    return s


def plain(s):
    return "\n".join([s["title"]] + (["Send to " + s["address"]] + ["  " + x for x in s["send"]] if s["address"] else []) + s["lines"] + (["Save this file: " + s["key"]] if s["key"] else []))


def watch(folder):
    shown = None
    while True:
        s = status(folder)
        if plain(s) != shown:
            shown = plain(s)
            print("\n" + shown, flush=True)
        if not s["running"]:
            return 1
        time.sleep(3)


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
    lock = runner.take_lock(folder)
    if lock is None:
        print("already running")
        return 0
    Miner(folder).work()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
