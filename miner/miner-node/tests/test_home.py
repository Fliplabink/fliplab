"""The miner on a person's own computer (miner/one-file/home.py): which computers it takes, its page, its built files, without a model or downloads."""

import hashlib
import http.client
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import pytest
from test_one_file import ONE_FILE, build

import home
import runner

CARD = {"name": "NVIDIA GeForce RTX 4070", "memoryMiB": 12282, "usedMiB": 500, "driver": "581.15", "generation": 8.9}
WINDOWS = {"os": "Windows", "osVersion": "10.0.26100", "machine": "AMD64", "memoryGB": 16.0, "freeDiskGB": 100.0, "installed": False, "gpus": [CARD]}
MAC = {"os": "Darwin", "osVersion": "15.5", "machine": "arm64", "memoryGB": 8.6, "freeDiskGB": 100.0, "installed": False, "gpus": []}
SETTINGS = ("m", "COIN", "https://market.example/", "https://www.example.com")


def test_which_devices_are_tried():
    windows = dict(WINDOWS)
    assert home.judge(windows) == ["cuda", "cpu"] and windows["cuda"] == "cu130"
    assert home.judge(MAC) == ["mps", "cpu"]
    assert home.judge({**WINDOWS, "gpus": []}) == ["cpu"]
    assert home.judge({**WINDOWS, "gpus": [{**CARD, "memoryMiB": 4096}]}) == ["cpu"]


@pytest.mark.parametrize("about, words", [
    ({**MAC, "machine": "x86_64"}, "Apple chip"), ({**MAC, "osVersion": "13.6"}, "macOS 14"), ({**WINDOWS, "machine": "ARM64"}, "Intel or AMD"),
    ({**WINDOWS, "memoryGB": 4.0}, "8 GB"), ({**MAC, "freeDiskGB": 3.0}, "disk space"), ({**WINDOWS, "os": "Linux"}, "Windows and Mac"),
    ({**WINDOWS, "gpus": [{**CARD, "driver": "537.58"}]}, "560 or newer"),
])
def test_other_computers_are_told_why(about, words):
    with pytest.raises(runner.Problem, match=words):
        home.judge(about)


def test_the_build_fits_the_card():
    def of(generation, driver):
        return home.cuda_build({"generation": generation, "driver": driver})

    assert of(12.0, "591.44") == of(8.6, "580.00") == "cu130"  # RTX 50, RTX 30
    assert of(6.1, "581.15") == of(8.6, "566.03") == "cu126"  # GTX 10 with any driver, RTX 30 with an older one
    for generation, driver, words in ((12.0, "572.16", "580"), (8.6, "551.0", "560"), (None, "580.1", "does not say")):
        with pytest.raises(runner.Problem, match=words):
            of(generation, driver)


@pytest.fixture
def miner(tmp_path, monkeypatch):
    monkeypatch.setenv("GPU_TEST_REHEARSAL", json.dumps({"python": sys.executable, "devices": ["mps", "cpu"], "models": [{"modelId": "Qwen2.5-1.5B-Instruct", "path": "none"}]}))
    folder = tmp_path / "m" / "files"
    (folder / "logs").mkdir(parents=True)
    (folder / "settings.json").write_text(json.dumps({"name": "m", "symbol": "COIN", "server": "https://market.example", "site": "https://www.example.com", "rpc": "http://127.0.0.1:1", "home": True}))
    return home.HomeMiner(folder)


def played(miner, monkeypatch, results):
    """Plays the doctor. results: device -> failed checks."""
    def run(key, command, env=None):
        assert command[command.index("--audit-on") + 1] == "cpu"
        failed = results[json.loads(command[command.index("--options") + 1])["device"]]
        report = {"checks": [{"check": c, "state": "fail", "detail": d} for c, d in failed.items()], "work": {"tokensPerSecond": 20}}
        Path(command[command.index("--out") + 1]).write_text(json.dumps(report))
        if failed:
            raise runner.Problem("the command ended with code 1")

    monkeypatch.setattr(miner, "run", run)
    miner.machine()


def test_a_graphics_chip_that_would_fail_an_audit_is_not_used(miner, monkeypatch):
    played(miner, monkeypatch, {"mps": {"fingerprints": "3 of 20 would pass"}, "cpu": {}})
    assert miner.trial()["device"] == "cpu"
    assert miner.options() == {"device": "cpu", "max_context": home.MAX_CONTEXT}
    assert json.loads(miner.runtime_env()["TRANSFORMERS_OPTIONS"])["device"] == "cpu" and miner.spec().endswith("@transformers")


def test_no_device_no_wallet(miner, monkeypatch):
    played(miner, monkeypatch, {"mps": {"fingerprints": "3 of 20 would pass"}, "cpu": {"speed": "2 tokens per second"}})
    monkeypatch.setattr(miner, "fetch_models", lambda: [])
    assert not miner.set_up()
    s = home.one_miner.status(miner.folder)
    assert "did not work on this computer" in s["title"] and "2 tokens per second" in s["lines"][0] and "3 of 20" in s["lines"][0]
    assert not miner.key_file.exists() and "rent" not in home.one_miner.plain(s)


def test_a_driver_update_repeats_the_check(miner, monkeypatch):
    miner.state["steps"] = {k: {"ok": True} for k in ("machine", "install", "models", "trial")}
    miner.save()
    assert set(home.HomeMiner(miner.folder).state["steps"]) == {"machine", "install", "models", "trial"}
    monkeypatch.setattr(runner, "gpus", lambda: [CARD])
    assert set(home.HomeMiner(miner.folder).state["steps"]) == {"models"}


def alive(pid):
    return "m_home_child" in runner.command_line(pid)


def test_programs_end_with_everything_they_started(miner):
    """On every system: halt(), a time limit, and what an earlier crash left running."""
    pids = miner.folder / "pids"
    code = "import subprocess,sys,time;p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(300)','m_home_child']);open(sys.argv[2],'a').write('%d ' % p.pid);time.sleep(300)"
    command = [sys.executable, "-c", code, "m_home_child", str(pids)]

    def children(n):
        for _ in range(200):
            found = [int(x) for x in pids.read_text().split()] if pids.exists() else []
            if len(found) == n and alive(found[-1]):
                return found
            time.sleep(0.1)
        raise AssertionError("the program did not start")

    miner.process = subprocess.Popen(command, **runner.OWN_GROUP)
    children(1)
    miner.halt()
    miner.deadline = time.time() + 5
    with pytest.raises(runner.Problem, match="time limit"):
        miner.run("trial", command)
    left = subprocess.Popen(command, cwd=str(miner.folder), **runner.OWN_GROUP)
    children(3)
    miner.state["command"] = left.pid
    miner.end_leftover()
    left.wait(20)
    time.sleep(1)
    assert not [pid for pid in children_of(pids) if alive(pid)]


def children_of(pids):
    return [int(x) for x in pids.read_text().split()]


def test_only_one_at_a_time(miner):
    assert not runner.is_running(miner.folder)
    lock = runner.take_lock(miner.folder)
    assert runner.is_running(miner.folder)
    lock.close()
    assert not runner.is_running(miner.folder)


def test_the_computer_says_how_much_memory_it_has():
    assert 0.5 < home.memory_gb() < 5000


def test_the_page_is_for_this_computer_and_never_holds_the_key(miner):
    miner.wallet()
    miner.state.update(phase="funds", facts={"needStake": str(10**18), "tokens": "0", "eth": "0"})
    miner.save()
    lock = runner.take_lock(miner.folder)
    address = home.serve_page(miner.folder)
    port = int(re.search(r":(\d+)/", address).group(1))

    def get(path, host):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request("GET", path, headers={"Host": host})
        r = c.getresponse()
        return r.status, r.read().decode()

    status, text = get("/", "127.0.0.1:%d" % port)
    lock.close()
    assert status == 200 and miner.state["address"] in text and "m-KEY.txt" in text and "Jupyter" not in text and "menu Run" not in text
    assert miner.key_file.read_text().strip()[2:] not in text
    assert get("/part", "127.0.0.1:%d" % port)[0] == 200
    for path, host in (("/", "evil.example"), ("/../key", "127.0.0.1:%d" % port), ("/key", "127.0.0.1:%d" % port)):
        assert get(path, host)[0] == 404


def test_the_built_program_and_its_starters(tmp_path):
    files = build.build_home(*SETTINGS)
    program = files["-home.py"]
    for name in ("-mac.sh", "-windows.ps1"):
        assert files[name].isascii() and not re.search(r"@[A-Z_]+@", files[name]), name
        assert hashlib.sha256(program.encode()).hexdigest() in files[name]
    if os.name != "nt":  # `bash` is another program there
        assert subprocess.run(["bash", "-n"], input=files["-mac.sh"].encode()).returncode == 0
    (tmp_path / "p.py").write_text(program, encoding="utf-8", newline="\n")
    r = subprocess.run([sys.executable, "p.py", str(tmp_path / "m"), "leave"], cwd=tmp_path, capture_output=True, text=True)
    assert r.returncode == 1 and "no miner on this computer" in r.stdout, r.stderr
    root = next((tmp_path / "m/files").glob("sources-*"))
    assert {p.relative_to(root).as_posix(): p.read_text(encoding="utf-8") for p in root.rglob("*") if p.is_file() and p.suffix != ".pyc"} == build.home_sources()


def test_the_downloads_on_the_website_are_built_from_these_sources():
    folder = ONE_FILE.parents[1] / "apps/web/public/files"
    program = next(folder.glob("*-home.py"), None)
    if program is None:
        pytest.skip("this copy of the repository has no built files")
    settings = json.loads(re.search(r'json\.loads\("""(\{"name.*?)"""', program.read_text(encoding="utf-8")).group(1))
    for end, text in build.build_home(**settings).items():
        assert (folder / (settings["name"] + end)).read_text(encoding="utf-8") == text, "run miner/one-file/build.py again, see docs/one-file-miner.md"


def test_the_same_versions_as_in_the_gpu_test():
    def pins(path):
        return dict(x.split("==") for x in path.read_text().splitlines() if "==" in x)

    measured = pins(ONE_FILE.parent / "gpu-test/requirements.txt")
    for name in ("windows", "macos"):
        mine = pins(ONE_FILE / f"requirements-{name}.txt")
        assert all(mine[k] == measured[k] for k in ("torch", "transformers", "tokenizers", "numpy", "web3"))
