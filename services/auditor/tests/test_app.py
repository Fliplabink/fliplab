import json

from conftest import nf
from fastapi.testclient import TestClient

from infer_auditor.app import build_app
from infer_auditor.config import load_settings


class Quiet(nf.FakeChain):
    def check_chain_id(self):
        pass

    def call(self, contract, fn, *args):
        return {"epochLength": 86400, "seedOf": (bytes(32), False)}[fn]


def test_http_surface(tmp_path, library):
    s = load_settings({
        "CHAIN_ID": "31337", "RPC_URL": "http://127.0.0.1:1", "EVIDENCE_URL": "http://e.test", "AUDITOR_KEY": nf.OTHER_KEY,
        "DEPLOYMENTS_JSON": nf.deployment_json(), "DATA_DIR": str(tmp_path),
    })
    app = build_app(s, start=False, chain=Quiet(), library=library)
    client, store = TestClient(app), app.state.auditor.store
    health = client.get("/health").json()
    assert health["ok"] and health["rateBps"] == 250 and health["epochMode"] == "commit" and len(health["models"]) == 2
    for i in range(3):
        store.queue_audit(f"0x{i:064x}", i, "0x" + "00" * 32, "epoch 1", False, 0)
    store.finish_audit(f"0x{0:064x}", 0, "pass", "Turn 0: fine", {"chunks": []}, "0x" + "ee" * 32, "0x" + "aa" * 32)
    first = client.get("/audits", params={"limit": 2}).json()
    assert [x["turnIndex"] for x in first["items"]] == [2, 1] and first["items"][0]["outcome"] == "pending"
    rest = client.get("/audits", params={"limit": 2, "before": first["nextCursor"]}).json()
    assert [x["outcome"] for x in rest["items"]] == ["pass"] and rest["nextCursor"] is None
    assert client.get("/audits", params={"limit": 1000}).status_code == 422
    assert client.get("/disputes").json()["items"] == []
    assert client.get("/epochs/1/sample").status_code == 404
    assert nf.OTHER_KEY[2:] not in json.dumps(health)
