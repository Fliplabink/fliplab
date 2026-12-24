"""Runs a miner on a rented machine as a background process that sets itself up. Standard library only, Python 3.8 or newer.

    one_miner.py start DIR   start it in the background, unless it runs; returns at once
    one_miner.py watch DIR   show how it is (stopping this does not stop the miner)
    one_miner.py work DIR    the work itself, in the foreground
    one_miner.py owner DIR   asks for the address of the main wallet, when it is needed and not known yet
    one_miner.py newkey DIR  puts the mining key aside, so that the next start makes another one

DIR/settings.json comes from the notebook. DIR/state.json says how far it is, DIR/key is the mining key, DIR/data the journal of
its work. DIR/owner is the address of the main wallet. The stake belongs to that wallet, which stakes on the website and authorizes
the mining key there. A miner without that file was set up the earlier way: its key owns the stake. The installation, the downloads and the lock are those of the GPU test (../gpu-test/runner.py).
A file DIR/leave asks a miner of the earlier way to stop taking work and to get its stake back. With a main wallet that is done on
the website.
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
OWNER = re.compile(r"^Main wallet: (0x[0-9a-fA-F]{40})\s*$", re.M)


def key_text(address, key, owner=None):
    if owner:
        return (
            "THE MINING KEY OF YOUR MINER. Show this file to nobody.\n\n"
            "This key does the work and pays the network's fees. It cannot take the stake or the earnings: they belong to your main wallet.\n"
            "But whoever has it can do false work in your miner's name, and that can cost the stake. If somebody may have seen it, open\n"
            "the miner page of the website with your main wallet and replace the key.\n\n"
            "Main wallet: %s\nMining key's address: %s\nKey: %s\n\n"
            "To go on with this miner on another machine, put this file next to the notebook, or into the miner's folder, before you start it.\n" % (owner, address, key)
        )
    return (
        "THE KEY OF YOUR MINER. Keep this file safe and show it to nobody.\n\n"
        "Whoever has this key owns the stake and the earnings of this miner. If the computer it runs on is lost and\n"
        "you do not have this file, they are lost for good. Nobody can bring them back.\n\n"
        "Address: %s\nKey: %s\n\n"
        "To go on with this miner on another machine, put this file next to the notebook, or into the miner's folder, before you start it.\n"
        "To take the stake and earnings out later, import the key into your wallet app as a new account.\n" % (address, key)
    )


def keccak(data):
    """Keccak-256, which Python's own library does not have. It is needed before anything is installed, to find typing errors."""
    mask, rate = 2**64 - 1, 136
    turn = lambda x, n: ((x << n) | (x >> (64 - n))) & mask if n else x  # noqa: E731
    data = bytearray(data) + b"\x01" + bytes(rate - len(data) % rate - 1)
    data[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for block in range(0, len(data), rate):
        for i in range(rate // 8):
            a[i % 5][i // 5] ^= int.from_bytes(data[block + 8 * i : block + 8 * i + 8], "little")
        bits = 1
        for _ in range(24):
            c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
            d = [c[x - 1] ^ turn(c[(x + 1) % 5], 1) for x in range(5)]
            a = [[a[x][y] ^ d[x] for y in range(5)] for x in range(5)]
            x, y, lane = 1, 0, a[1][0]
            for t in range(24):
                x, y = y, (2 * x + 3 * y) % 5
                lane, a[x][y] = a[x][y], turn(lane, (t + 1) * (t + 2) // 2 % 64)
            a = [[a[x][y] ^ (~a[(x + 1) % 5][y] & a[(x + 2) % 5][y] & mask) for y in range(5)] for x in range(5)]
            for j in range(7):
                if bits & 1:
                    a[0][0] ^= 1 << (2**j - 1)
                bits = bits << 1 ^ (0x171 if bits & 0x80 else 0)
    return b"".join(a[i % 5][i // 5].to_bytes(8, "little") for i in range(4))


def wallet_address(text):
    """The address in the usual spelling. Problem says what is wrong with it, without repeating it."""
    text = text.strip()
    if re.search(r"[0-9a-fA-F]{64}", text) or len(text.split()) >= 12:
        raise Problem("That looks like a private key or recovery words. Nobody needs them here, and nothing was saved. Only the public address is asked for: 0x and 40 more characters")
    if not re.match(r"0[xX][0-9a-fA-F]{40}$", text):
        raise Problem("That is not the address of a wallet. It is 0x and 40 more characters")
    plain = text[2:].lower()
    mark = keccak(plain.encode()).hex()
    right = "0x" + "".join(c.upper() if int(m, 16) > 7 else c for c, m in zip(plain, mark))
    if text[2:] not in (plain, plain.upper(), right[2:]):
        raise Problem("There is a typing error in this address. Copy it from your wallet app")
    if not int(plain, 16):
        raise Problem("That is not the address of a wallet")
    return right


def owner_of(folder):
    path = Path(folder) / "owner"
    return path.read_text().strip() if path.exists() else None


def key_files(folder, name):
    return sorted(Path(folder).parent.glob(name + "-KEY*.txt"))


def needs_owner(folder, settings):
    """Whether the person has to say what their main wallet is. Not for a miner that was set up the earlier way, and not where the
    marketplace has no contract for it. When that cannot be found out now, the miner itself says so later."""
    folder = Path(folder)
    if owner_of(folder):
        return False
    if read_json(folder / "state.json", {}).get("phase") == "owner":
        return True
    if (folder / "key").exists() or key_files(folder, settings["name"]):
        return False
    deployment = read_json(folder / "deployment.json")
    if deployment is None:
        try:
            deployment = ask(settings["server"], "/deployment.json")
        except (OSError, ValueError):
            return False
    return "MinerAccounts" in deployment.get("contracts", {})


def ask(server, path):
    request = urllib.request.Request(server + path, headers={"User-Agent": "one-file-miner"})
    with urllib.request.urlopen(request, timeout=20) as r:
        return json.loads(r.read(1_000_000))


def read_line(prompt):
    """A line that the person types. The program may itself have come through a pipe, then it asks the terminal."""
    if sys.stdin and sys.stdin.isatty():
        return input(prompt)
    with open("/dev/tty", "r+b", buffering=0) as terminal:
        terminal.write(prompt.encode())
        line = b""
        while not line.endswith(b"\n"):
            more = terminal.read(1)
            if not more:
                raise EOFError
            line += more
        return line.decode("utf-8", "replace")


def ask_owner(folder, settings, read=read_line, say=print):
    """Asks for the main wallet if that is needed. MAIN_WALLET in the environment answers it where nobody can type."""
    folder = Path(folder)
    if not needs_owner(folder, settings):
        return
    given = os.environ.get("MAIN_WALLET")
    say(
        "\nYour stake stays in the name of your main wallet, the one that holds your %s.\n"
        "Paste the ADDRESS of that wallet. It is public and starts with 0x.\n"
        "Never type its private key or its recovery words, here or anywhere else. This miner makes a key of its own for the work.\n" % settings["symbol"]
    )
    while True:
        try:
            wallet = wallet_address(given or read("Address of your main wallet: "))
            if wallet.lower() == read_json(folder / "state.json", {}).get("address", "").lower():
                raise Problem("That is the address of the mining key. It must be another wallet, whose key is not on this machine")
            break
        except Problem as e:
            say("%s." % e.args[0])
            if given:
                return
        except (OSError, EOFError, RuntimeError):  # the last one: a notebook without an input box
            say("Nothing can be typed here. Start it again with MAIN_WALLET=0x... in front of the command.")
            return
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "owner").write_text(wallet + "\n")
    say("Main wallet: %s\n" % wallet)


def new_key(folder, settings):
    """Puts the mining key aside. The next start makes another one, and the owner authorizes it on the website."""
    folder = Path(folder)
    if not owner_of(folder):
        return "This works only for a miner whose stake belongs to a main wallet. Here the key itself owns the stake."
    if runner.is_running(folder):
        return "Stop the miner first, then do this again."
    mark = time.strftime("%Y%m%d-%H%M%S")
    for path in key_files(folder, settings["name"]):
        os.replace(str(path), str(path.with_name("OLD-%s-%s" % (mark, path.name))))
    if (folder / "key").exists():
        os.replace(str(folder / "key"), str(folder / ("old-key-" + mark)))
    state = read_json(folder / "state.json", {})
    for name in ("address", "keyFile", "account", "registered", "facts", "phase"):
        state.pop(name, None)
    state["newKey"] = True
    write_json(folder / "state.json", state)
    return "The old mining key is put aside. Start the miner: it makes a new key and shows the link with which your main wallet authorizes it. Do that soon, because the miner does not work until then."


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
        self.failures = self.missing = 0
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

    def tool(self, command, *more):
        env = {**self.python_env(), "CHAIN_ID": "4663", "RPC_URL": self.settings["rpc"], "DEPLOYMENTS_JSON": str(self.deployment_file)}
        r = subprocess.run([str(self.python), str(HERE / "tool.py"), command, str(self.key_file), *more], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, env=env, timeout=200)
        try:
            answer = json.loads(r.stdout.strip().splitlines()[-1])
        except (IndexError, ValueError):
            raise Problem("the wallet tool gave no answer")
        if "error" in answer:
            raise Problem(answer["error"])
        return answer

    def wallet(self):
        """The key: the one in the folder, else one the person put next to the notebook, else a new one. Always with a copy to save.
        Such a file also names the main wallet."""
        name = self.settings["name"] + "-KEY"
        if not self.key_file.exists():
            texts = [f.read_text(errors="replace") for f in key_files(self.folder, self.settings["name"])]
            found = {k.lower() for text in texts for k in KEY.findall(text)}
            if len(found) > 1:
                raise Problem("there are several key files with different keys next to the notebook. Leave only the right one there")
            owners = {o.lower(): o for text in texts for o in OWNER.findall(text)}
            if len(owners) == 1 and not owner_of(self.folder):
                (self.folder / "owner").write_text(wallet_address(*owners.values()) + "\n")
            if found:
                new = self.key_file.with_name("key.new")
                with open(os.open(str(new), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                    f.write(found.pop() + "\n")
                os.replace(str(new), str(self.key_file))
        address, owner = self.tool("key")["address"], owner_of(self.folder)
        copy, key = self.folder.parent / (name + ".txt"), self.key_file.read_text().strip()
        if not copy.exists() or (owner and not OWNER.search(copy.read_text(errors="replace")) and set(KEY.findall(copy.read_text(errors="replace"))) == {key}):
            with open(os.open(str(copy), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                f.write(key_text(address, key, owner))
        self.state.update(address=address, keyFile=copy.name)
        self.save()

    # ---------------------------------------------------------------- the marketplace

    def get(self, path):
        return ask(self.server, path)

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
        for name in ("PUBLIC_ENDPOINT", "MINER_STAKE", "CAPACITY_GN", "RPC_FALLBACK_URL", "START_BLOCK", "OWNER_WALLET"):
            env.pop(name, None)
        if owner_of(self.folder):
            env["OWNER_WALLET"] = owner_of(self.folder)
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
            self.looked = 0.0  # perhaps the owner has replaced the key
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
        waiting = self.state.get("phase") in ("funds", "closed", "leaving", "left", "stake", "owner")
        owner = owner_of(self.folder)
        if waiting or not self.state.get("facts") or time.time() - self.looked > 120:
            self.state["facts"] = self.tool("look", *([owner] if owner else []))
            self.looked = time.time()
        f = self.state["facts"]
        if owner:
            return self.owned_turn(f)
        leave = (self.folder / "leave").exists()
        if f["state"] == "None" and not leave and not self.running() and int(f["tokens"]) == 0 and "MinerAccounts" in read_json(self.deployment_file)["contracts"]:
            self.show("owner")
            return 10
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

    def owned_turn(self, f):
        """The same when the stake belongs to a main wallet: staking and leaving happen on the website, this only works."""
        if not f.get("account"):
            self.missing += 1
            if self.state.get("account") and self.missing < 2:
                self.looked = 0.0  # one server that is behind is no reason to stop
                return 5
            self.halt()
            if self.state.get("account"):
                self.show("replaced")
                return 60
            self.show("stake")
            return 10
        self.missing = 0
        self.state["account"] = f["account"]
        self.state.pop("newKey", None)
        if f["state"] == "Ejected":
            self.halt()
            self.show("ejected")
            return 600
        if f["state"] == "None" and not f["stakeWaiting"]:
            self.halt()  # with nothing open the owner leaves in one step, while the miner still runs
        if f["state"] == "None" and not self.running():
            if not f["stakeWaiting"]:
                self.show("left")  # the owner has taken the stake out. After staking again it goes on
                return 30
            if int(f["tokens"]) < int(f["needStake"]):
                self.show("stake")
                return 10
            if int(f["eth"]) < ETH_LEAST:
                self.show("stake", "fees")
                return 10
        if f["state"] in ("Active", "Unstaking"):
            self.state["registered"] = True
        if f["state"] == "Unstaking":
            if f["openWork"] == 0 and f["openDisputes"] == 0:
                self.halt()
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
            pause, ready = 1, False
            while True:
                try:
                    if not ready:
                        self.wallet()
                        ready = True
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
    owner = owner_of(folder)
    page = site + "/miner"
    s = {"home": home, "running": running, "owner": owner, "link": None, "address": None, "send": [], "key": state.get("keyFile"), "tone": "work", "lines": []}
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
    elif phase == "owner":
        s.update(tone="wait", title="Your turn: say what your main wallet is")
        s["lines"] = [("Close the window of the miner and start it again" if home else again) + ". It asks for the address of the wallet that holds your %s." % symbol, "It never asks for a private key or recovery words."]
    elif phase == "stake" and state.get("note") == "fees":
        s.update(tone="wait", title="Your turn: ETH for the network's fees", address=state["address"], send=["%s ETH" % amount(ETH_ASK - int(facts["eth"]))])
        s["lines"] = ["Your stake has arrived. The mining key also needs a little ETH on Robinhood Chain to register the miner. It goes on by itself."]
    elif phase == "stake":
        s.update(tone="wait", title="Your turn: authorize the new mining key" if state.get("newKey") else "Your turn: stake from your main wallet", link="%s?key=%s" % (page, state["address"]))
        s["lines"] = [
            "Your main wallet: %s" % owner, "Address of the mining key: %s. Check that the website shows the same one." % state["address"],
            "The stake is at least %s %s, and stays in the name of your main wallet. You get it back when you leave: at once if there is no paid job from the last 3 days, no unfinished work and no open dispute, otherwise as soon as that is over. A miner that cheats loses all of it." % (amount(facts["needStake"], 2), symbol),
            "Never type the main wallet's private key or recovery words anywhere. Your wallet app confirms everything.",
            "The mining key on this machine cannot take the stake. Somebody who steals it could still do false work, which can cost the stake. Then replace it on the same page.",
            "It goes on by itself within a minute after you have staked. To give a miner that you already have this new key, use the same page: its stake stays where it is.",
        ]
    elif phase == "replaced":
        s.update(tone="bad", title="Your main wallet has replaced this mining key", lines=["This miner has stopped, because its key can do nothing any more. The miner with the new key goes on.", "If that was not you, open %s with your main wallet and look at it now." % page])
    elif phase == "funds":
        need, have, eth = int(facts["needStake"]), int(facts["tokens"]), int(facts["eth"])
        s.update(tone="wait", title="Your turn: fund the miner", address=state["address"])
        if have < need:
            s["send"].append("%s %s" % (amount(need - have, 2), symbol))
        if eth < ETH_LEAST:
            s["send"].append("%s ETH" % amount(ETH_ASK - eth))
        s["lines"] = ["Both on Robinhood Chain. It goes on by itself within a minute after they arrive.", "The %s is your stake. You get it back when you leave: at once if there is no paid job from the last 3 days, no unfinished work and no open dispute, otherwise as soon as that is over. A miner that cheats loses all of it." % symbol]
    elif phase == "starting":
        s["title"] = {"again": "Starting again in a moment", "connecting": "Almost ready: connecting"}.get(state.get("note"), "Starting the miner")
        s["lines"] = ["This takes 2 to 4 minutes."] + (["Last problem: " + state["lastError"]] if state.get("lastError") else [])
    elif phase == "live":
        s.update(tone="good", title="LIVE: your miner takes customers")
        n = state.get("served") or {}
        s["lines"] = ["Answers given: %d" % n.get("turns", 0), "Jobs not paid out yet: %d" % n.get("unpaid", 0)]
        s["lines"].append("Pay goes to your main wallet %s. For fees the mining key has %s ETH" % (owner, amount(facts.get("eth", 0))) if owner else "In the miner's wallet: %s %s and %s ETH" % (amount(facts.get("tokens", 0), 2), symbol, amount(facts.get("eth", 0))))
        if int(facts.get("eth", ETH_LEAST)) < ETH_LEAST // 2:
            s.update(address=state["address"], send=["%s ETH" % amount(ETH_ASK)])
            s["lines"].append("The miner is running out of ETH for fees. Please send a little more on Robinhood Chain.")
        s["lines"] += ["Problem right now: " + p for p in state.get("problems", [])]
        s["lines"].append("Pay for a job arrives about 3 days after the job ends. " + (STAY_ON if home else "Keep the machine rented: without it the miner earns nothing, and customers it has accepted are let down."))
    elif phase in ("leaving", "left"):
        at = facts.get("withdrawableAt", 0)
        free = "Your stake is free now" if at <= facts.get("now", 0) else "Your stake is free on " + time.strftime("%d %B %Y, %H:%M UTC", time.gmtime(at))
        if phase == "left" and owner:
            s.update(tone="good", title="The miner has left" if state.get("registered") else "The stake is back in your main wallet", lines=["Your main wallet is %s." % owner, "You can delete the miner's folder now." if home else "You can destroy this machine now.", "To mine again instead, leave this on, open %s with your main wallet and stake again. It then goes on by itself." % page])
        elif phase == "left":
            s.update(tone="good", title="The miner has left", lines=["Everything is in the miner's wallet: %s %s and %s ETH." % (amount(facts.get("tokens", 0), 2), symbol, amount(facts.get("eth", 0))), "Import the key from your key file into your wallet app to use it. " + ("Then you can delete the miner's folder, but keep the key file." if home else "Then you can destroy this machine.")])
        elif state.get("note") == "free":
            s.update(tone="good", title="You can switch the miner off now" if home else "You can destroy this machine now", lines=["All jobs are finished.", "%s. Open %s with your main wallet and take it out." % (free, page)] if owner else ["All jobs are finished and paid.", "%s. Import the key from your key file into your wallet app, open %s/miner and take it out there." % (free, site)])
        else:
            s.update(tone="wait", title="Leaving: keep this computer on" if home else "Leaving: keep this machine rented", lines=["It takes no new customers. %d finished jobs are still being settled, which takes about 3 days." % facts.get("openWork", 0), "If you %s before that," % ("switch the miner off" if home else "destroy the machine") + " you can lose this pay and even the stake.", "Your stake is free as soon as they are settled and no dispute is open."])
    elif phase == "ejected":
        s.update(tone="bad", title="This miner was removed from the marketplace", lines=["A check found wrong work, and the stake is gone. Please send us a screenshot."])
    if owner and phase in ("live", "starting") and (folder / "leave").exists():
        s["lines"].insert(0, "To leave, open %s with your main wallet and choose to leave there. Keep the miner on until it says that you can stop it." % page)
    if state.get("trouble"):
        s["lines"].append("Waiting: " + state["trouble"])
    if not running and phase not in ("failed",):
        s.update(tone="bad", title="The miner is not running")
        s["lines"].insert(0, again + ". It goes on where it was.")
    s["lines"] = [x for x in s["lines"] if x]
    return s


def plain(s):
    return "\n".join([s["title"]] + (["Open this page and connect your main wallet:", "  " + s["link"]] if s["link"] else []) + (["Send to " + s["address"]] + ["  " + x for x in s["send"]] if s["address"] else []) + s["lines"] + (["Save this file: " + s["key"]] if s["key"] else []))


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
    if len(argv) != 3 or argv[1] not in ("start", "watch", "work", "owner", "newkey"):
        print(__doc__)
        return 2
    folder = Path(argv[2]).resolve()
    if argv[1] in ("owner", "newkey"):
        settings = read_json(folder / "settings.json")
        if argv[1] == "owner":
            ask_owner(folder, settings)
        else:
            print(new_key(folder, settings))
        return 0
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
