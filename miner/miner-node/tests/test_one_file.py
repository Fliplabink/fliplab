"""The one-file miner (miner/one-file): the built files, what the page says, and its decisions, without a GPU, vLLM or downloads."""

import ast
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

ONE_FILE = Path(__file__).resolve().parents[2] / "one-file"
sys.path.insert(0, str(ONE_FILE))
import one_miner  # noqa: E402

spec = importlib.util.spec_from_file_location("one_file_build", ONE_FILE / "build.py")
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)
ARGS = ("m", "COIN", "https://market.example/", "https://www.example.com")
ADDRESS = "0x" + "Ab" * 20


def test_both_files_hold_the_same_sources(tmp_path):
    notebook, script = build.build(*ARGS)
    code = "".join(json.loads(notebook)["cells"][0]["source"])
    ast.parse(code, feature_version=(3, 8))
    files = build.sources()
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    subprocess.run([sys.executable, "-"], input=code.replace("import miner_panel\n\nminer_panel.run", "print"), text=True, cwd=tmp_path / "a", check=True)
    leave = json.loads((tmp_path / "a/m-LEAVE.ipynb").read_text())
    ast.parse("".join(leave["cells"][0]["source"]))
    (root,) = (tmp_path / "a/miner-files").iterdir()
    assert root.name in "".join(leave["cells"][0]["source"])
    subprocess.run(["bash"], input=script.split('if [ "${1:-}" = leave ]')[0], text=True, cwd=tmp_path / "b", check=True)
    settings = json.loads((tmp_path / "b/miner-files/settings.json").read_text())
    assert settings == {"name": "m", "symbol": "COIN", "server": "https://market.example", "site": "https://www.example.com", "rpc": build.RPC}
    for folder in (root, next((tmp_path / "b/miner-files").glob("sources-*"))):
        assert {str(p.relative_to(folder)): p.read_text().rstrip("\n") for p in folder.rglob("*") if p.is_file()} == {k: v.rstrip("\n") for k, v in files.items()}
    assert {"sdk-py/src/infer_sdk/abis.json", "miner-node/src/infer_miner/relay.py", "gpu-test/runner.py", "one-file/tool.py"} <= set(files)


def test_the_kernel_side_runs_on_old_python():
    for name in ("one_miner.py", "miner_panel.py"):
        ast.parse((ONE_FILE / name).read_text(), feature_version=(3, 8))


FACTS = {"address": ADDRESS, "eth": "0", "tokens": "0", "needStake": str(1234567 * 10**15 + 1), "state": "None", "stake": "0", "openWork": 0, "openDisputes": 0, "withdrawableAt": 0, "now": 1000}


@pytest.fixture
def miner(tmp_path, monkeypatch):
    """A miner that is set up. The marketplace, the chain and the process of the miner are played by the test."""
    monkeypatch.setenv("GPU_TEST_REHEARSAL", json.dumps({"python": sys.executable}))
    folder = tmp_path / "miner-files"
    (folder / "logs").mkdir(parents=True)
    (folder / "settings.json").write_text(json.dumps({"name": "m", "symbol": "COIN", "server": "https://market.example", "site": "https://www.example.com", "rpc": "http://127.0.0.1:1"}))
    m = one_miner.Miner(folder)
    m.state["steps"] = {k: {"ok": True} for k, *_ in one_miner.SETUP}
    m.facts, m.sent, m.up, m.starts, m.answers = dict(FACTS), [], False, 0, {"/health": {"state": "prepared"}}
    tool = m.tool

    def play(command):
        if command == "key":
            return tool(command)
        if command == "look":
            return dict(m.facts)
        m.sent.append(command)
        m.facts.update({"leave": {"state": "Unstaking", "withdrawableAt": 5000}, "withdraw": {"state": "None"}}[command])

    def launch():
        m.up, m.starts, m.started = True, m.starts + 1, time.time()
        m.state["pricedAt"] = m.market["usd"]

    monkeypatch.setattr(m, "tool", play)
    monkeypatch.setattr(m, "get", lambda path: m.answers[path])
    monkeypatch.setattr(m, "launch", launch)
    monkeypatch.setattr(m, "running", lambda: m.up)
    monkeypatch.setattr(m, "halt", lambda: setattr(m, "up", False))
    monkeypatch.setattr(m, "health", lambda: {"ok": True, "relay": True, "problems": {}})
    monkeypatch.setattr(one_miner.runner, "is_running", lambda _: True)
    m.wallet()

    def step():
        m.looked = m.asked = 0
        m.turn()
        return one_miner.status(folder)

    m.step = step
    return m


def test_from_waiting_to_live_to_leaving(miner):
    s = miner.step()
    assert "not open yet" in s["title"] and not s["address"]
    miner.answers.update({"/health": {"state": "live", "tokenUsd": {"price": 0.0001}}, "/deployment.json": {"chainId": 4663, "contracts": {"MinerRegistry": ADDRESS}}})
    s = miner.step()
    assert s["address"] == miner.state["address"] and s["send"] == ["1234.57 COIN", "0.0001 ETH"]
    miner.facts.update(tokens=FACTS["needStake"])
    assert miner.step()["send"] == ["0.0001 ETH"] and miner.starts == 0
    miner.facts.update(eth=str(10**15))
    assert "Starting" in miner.step()["title"] and miner.starts == 1
    miner.facts.update(state="Active", tokens="0")
    assert miner.step()["title"].startswith("LIVE")
    # The price of the token doubles: new prices, but not more often than every six hours.
    miner.answers["/health"]["tokenUsd"]["price"] = 0.0002
    miner.step()
    assert miner.starts == 1
    miner.started -= 7 * 3600
    miner.step()
    assert miner.starts == 2 and miner.state["pricedAt"] == 0.0002
    (miner.folder / "leave").touch()
    miner.step()
    assert miner.sent == ["leave"]
    miner.facts.update(openWork=2)
    s = miner.step()
    assert "keep this machine" in s["title"] and any("2 finished jobs" in x for x in s["lines"]) and miner.up
    miner.facts.update(openWork=0)
    assert "destroy this machine now" in miner.step()["title"] and not miner.up
    miner.facts.update(now=5000)
    miner.step()
    assert miner.sent == ["leave", "withdraw"] and "has left" in miner.step()["title"]
    assert miner.starts == 2


def test_a_thrown_out_miner_stops(miner):
    miner.answers.update({"/health": {"state": "live", "tokenUsd": {"price": 1}}, "/deployment.json": {"chainId": 4663, "contracts": {"MinerRegistry": ADDRESS}}})
    miner.facts.update(state="Ejected")
    assert "removed" in miner.step()["title"] and not miner.up


def test_the_key_is_kept_and_comes_back(miner, tmp_path):
    copy = tmp_path / "m-KEY.txt"
    key = miner.key_file.read_text().strip()
    assert key in copy.read_text() and miner.state["address"] in copy.read_text()
    assert miner.key_file.stat().st_mode & 0o777 == 0o600 and copy.stat().st_mode & 0o777 == 0o600
    for f in miner.logs.iterdir():
        assert key[2:] not in f.read_text()
    assert key[2:] not in (miner.folder / "state.json").read_text()
    # Another machine: only the saved file, renamed by the phone.
    copy.rename(tmp_path / "m-KEY (1).txt")
    miner.key_file.unlink()
    miner.wallet()
    assert miner.key_file.read_text().strip() == key
    miner.key_file.unlink()
    (tmp_path / "m-KEY-other.txt").write_text("0x" + "12" * 32)
    with pytest.raises(one_miner.Problem, match="different keys"):
        miner.wallet()


def test_amounts_are_never_rounded_down():
    assert [one_miner.amount(x, 2) for x in (0, 1, 10**18, 15 * 10**17, 10**18 + 1)] == ["0", "0.01", "1", "1.5", "1.01"]


def test_a_machine_that_fails_says_so(tmp_path, monkeypatch):
    monkeypatch.setenv("GPU_TEST_REHEARSAL", json.dumps({"python": "/bin/false"}))
    folder = tmp_path / "miner-files"
    assert one_miner.start(folder, {"name": "m", "symbol": "COIN", "server": "https://market.example", "site": "", "rpc": ""}) == "started"
    for _ in range(100):
        s = one_miner.status(folder)
        if s["tone"] == "bad" and not s["running"]:
            break
        time.sleep(0.05)
    assert s["title"] == "This machine did not work" and "code 1" in s["lines"][0]
    assert not (folder / "key").exists() and not s["address"]


def test_the_download_on_the_website_is_built_from_these_sources():
    folder = ONE_FILE.parents[1] / "apps/web/public/files"
    notebook = next(folder.glob("*.ipynb"), None)
    if notebook is None:
        pytest.skip("this copy of the repository has no built files")
    script = notebook.with_suffix(".sh").read_text(encoding="utf-8")
    settings = json.loads(next(x for x in script.splitlines() if x.startswith("printf '%s\\n' '{")).split("'")[3])
    assert (notebook.read_text(encoding="utf-8"), script) == build.build(**settings), "run miner/one-file/build.py again, see docs/one-file-miner.md"
