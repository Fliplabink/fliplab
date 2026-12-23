"""The miner's half of the relay, against the real other half (services/relay/relay.mjs) in a Node process."""

import json
import shutil
import socket
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest
import uvicorn

from conftest import MINER, MINER_KEY, ROOT, WORK, make_env
from infer_miner.app import build_app
from infer_miner.config import ConfigError, Settings, load
from infer_miner.relay import Relay, local_request

SERVER = """
import { createFront } from "%(root)s/scripts/server/front.mjs";
import { createRelay } from "%(root)s/services/relay/relay.mjs";
const relay = createRelay({ chainId: 31337, allowed: async () => true, say: (t) => console.log(t) });
createFront({ services: {}, relay, health: async () => ({ ok: true, miners: relay.connected() }) }).listen(%(port)d, "127.0.0.1");
"""


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def until(check, seconds=15):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.05)
    raise AssertionError("it did not happen in time")


class Server:
    def __init__(self):
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"

    def start(self):
        code = SERVER % {"root": ROOT, "port": self.port}
        self.process = subprocess.Popen(["node", "--no-warnings", "--input-type=module", "-e", code], cwd=ROOT / "services/relay", stdout=subprocess.DEVNULL)
        return self

    def stop(self):
        self.process.kill()
        self.process.wait()

    def miners(self):
        try:
            return httpx.get(f"{self.url}/health", timeout=2, trust_env=False).json()["miners"]
        except (httpx.HTTPError, ValueError):
            return []


@pytest.fixture
def relay_server():
    if not shutil.which("node") or not (ROOT / "services/relay/node_modules/ws").exists():
        pytest.skip("needs Node and the installed packages")
    server = Server().start()
    yield server
    server.stop()


@pytest.fixture
def behind(relay_server, make_node):
    """A node that listens on this computer only and is reached through the relay."""
    node = make_node(RELAY_URL=relay_server.url, PUBLIC_ENDPOINT="", PORT=str(free_port()))
    node.open_channel()
    s = node.settings
    http = uvicorn.Server(uvicorn.Config(node.app, host="127.0.0.1", port=s.PORT, log_level="warning"))
    thread = threading.Thread(target=http.run, daemon=True)
    thread.start()
    relay = Relay(s.RELAY_URL, s.CHAIN_ID, node.chain.key, s.PORT)
    relay.start()
    until(lambda: relay.connected and relay_server.miners() == [MINER])
    yield node, relay
    relay.stop()
    assert not relay._thread.is_alive()
    http.should_exit = True
    thread.join(10)


def body(node, text, **extra):
    request = {"model": node.model.model_id, "messages": [{"role": "user", "content": text}], "max_tokens": 64, **extra}
    return {"request": request, "auth": node.auth(request)}


def test_customers_are_served_through_the_relay(behind):
    node, _ = behind
    url = node.settings.PUBLIC_ENDPOINT
    assert url.endswith(f"/m/{MINER}")
    with httpx.Client(trust_env=False, timeout=30) as c:
        assert c.get(f"{url}/info").json()["miner"] == MINER
        assert c.post(f"{url}/channels/{WORK}/turns", content=b"{").status_code == 400
        first = c.post(f"{url}/channels/{WORK}/turns", json=body(node, "What is a miner?"))
        assert first.status_code == 200 and first.json()["infer"]
        signed = node.sign_state(first.json()["infer"]["nextState"])
        with c.stream("POST", f"{url}/channels/{WORK}/turns", json={**body(node, "And now?", stream=True), "state": signed}) as r:
            assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
            lines = [line for line in r.iter_lines() if line]
        assert lines[-1] == "data: [DONE]" and "event: infer" in lines
        with ThreadPoolExecutor(20) as pool:
            assert {r.status_code for r in pool.map(lambda _: c.get(f"{url}/health"), range(100))} == {200}


def test_the_connection_comes_back(behind, relay_server):
    node, relay = behind
    relay_server.stop()
    until(lambda: not relay.connected)
    assert relay.problem
    relay_server.start()
    until(lambda: relay_server.miners() == [MINER])
    assert httpx.get(f"{node.settings.PUBLIC_ENDPOINT}/info", trust_env=False).status_code == 200


def request_of(**head):
    return json.dumps({"method": "GET", "path": "/info", "client": "203.0.113.9", **head}).encode() + b"\nbody\nmore"


def test_only_public_routes_can_be_asked_for():
    method, path, headers, content = local_request(request_of(type="application/json", accept=None))
    assert (method, path, content) == ("GET", "/info", b"body\nmore")
    assert headers == {"content-type": "application/json", "x-forwarded-for": "203.0.113.9"}
    assert "x-forwarded-for" not in local_request(request_of(client="127.0.0.1, 1.2.3.4"))[2]
    for bad in ({"path": "/info?x"}, {"path": "/docs"}, {"path": "/info\n"}, {"path": "http://example.com/info"}, {"path": "/../info"}, {"method": "DELETE"}, {"method": "POST"}, {"path": 5}):
        with pytest.raises(ValueError):
            local_request(request_of(**bad))


def test_settings(tmp_path):
    env = make_env(tmp_path, RELAY_URL="https://relay.example/", PUBLIC_ENDPOINT="")
    assert load(Settings, env).PUBLIC_ENDPOINT == f"https://relay.example/m/{MINER}"
    assert load(Settings, {**env, "PUBLIC_ENDPOINT": "https://own.example"}).PUBLIC_ENDPOINT == "https://own.example"
    with pytest.raises(ConfigError, match="fixed PORT"):
        load(Settings, {**env, "PORT": "0"})
    with pytest.raises(ConfigError) as e:
        load(Settings, {**env, "MINER_PRIVATE_KEY": "0x12"})
    assert "0x12" not in str(e.value) and "MINER_PRIVATE_KEY" in str(e.value)
    assert MINER_KEY not in repr(load(Settings, env))


def test_the_node_says_whether_it_is_connected(node):
    assert "relay" not in node.client.get("/health").json()
    s = node.settings.model_copy(update={"RELAY_URL": "http://127.0.0.1:1"})
    app = build_app(s, chain=node.chain, models=node.models)
    health = next(r.endpoint for r in app.routes if r.path == "/health")
    assert health()["relay"] is False
