"""Local network for end-to-end tests: that of the miner package (anvil, the real deploy script, the real miner app and an
in-memory evidence store) plus the auditor."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import httpx
import pytest

from infer_auditor.app import build_auditor
from infer_auditor.checker import ModelLibrary
from infer_auditor.config import load_settings

ROOT = Path(__file__).resolve().parents[3]

spec = importlib.util.spec_from_file_location("node_fixtures", ROOT / "miner/miner-node/tests/conftest.py")
nf = importlib.util.module_from_spec(spec)
sys.modules["node_fixtures"] = nf
spec.loader.exec_module(nf)

OPERATOR_KEY, MINER_KEY, BUYER_KEY, CHALLENGER_KEY, E18 = nf.OPERATOR_KEY, nf.MINER_KEY, nf.BUYER_KEY, nf.OTHER_KEY, nf.E18
anvil, net = nf.anvil, nf.net


@pytest.fixture(scope="session")
def library():
    return ModelLibrary(None, "transformers")


class Network(nf.Network):
    def __init__(self, url: str, deployment: str, path: Path, library: ModelLibrary):
        super().__init__(url, deployment, path)
        self.library = library

    def auditor(self, **env):
        settings = load_settings({
            "CHAIN_ID": "31337", "EVIDENCE_URL": "http://evidence.test", "AUDITOR_KEY": OPERATOR_KEY, "AUDIT_RATE_BPS": "10000",
            "AUDIT_EPOCH_MODE": "immediate", "DATA_DIR": str(self.path / "auditor"), **self.env, **env,
        })
        return build_auditor(settings, library=self.library, http=httpx.Client(transport=httpx.MockTransport(self.evidence)))


@pytest.fixture
def network_type(library):
    return lambda url, deployment, path: Network(url, deployment, path, library)


def outcomes(auditor) -> list[str]:
    return [r["outcome"] for r in auditor.store.rows("SELECT outcome FROM audits ORDER BY work_id")]
