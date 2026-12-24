"""The token contract of the programme on a local chain: each day once, also after a restart, and nothing for cheaters."""

import re
import subprocess
from pathlib import Path

import pytest
from conftest import BUYER_KEY, E18, MINER_KEY, OPERATOR_KEY
from eth_account import Account

from infer_auditor.config import load_settings
from infer_auditor.minting import CONTRACT, Minting
from infer_auditor.points import DAY, Points
from infer_auditor.store import Store
from infer_miner.chain import ChainError
from infer_miner.config import ConfigError

A, B = (Account.from_key(k).address.lower() for k in (MINER_KEY, BUYER_KEY))


@pytest.fixture
def minting(net, request):
    chain = net.wallet(OPERATOR_KEY)
    start = (chain.now() // DAY - 3) * DAY
    project = Path(request.config.cache.mkdir("deploy")) / "packages/contracts"

    def deploy(at):
        r = subprocess.run(
            ["forge", "create", "src/EarlyMinerToken.sol:EarlyMinerToken", "--rpc-url", net.url, "--broadcast", "--offline", "--private-key", OPERATOR_KEY,
             "--constructor-args", "Early", "EARLY", chain.addresses["MinerRegistry"], chain.address, str(at)],
            cwd=project, capture_output=True, text=True, timeout=300,
        )
        assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
        return re.search(r"Deployed to: (0x\w{40})", r.stdout)[1]

    points = Points(start, chain, Store(":memory:"), net.library, 0)
    return Minting(deploy(start), chain, points), deploy


def settle(points, day, shares):
    points.store.settle_points(day, [(day, m, 1, n) for m, n in shares.items()], sum(shares.values()))


def balance(m, who):
    return m.chain.call(CONTRACT, "balanceOf", Account.from_key({A: MINER_KEY, B: BUYER_KEY}[who]).address)


def test_each_day_once_and_nothing_for_cheaters(minting, monkeypatch):
    m, _ = minting
    sent = []
    send = m.chain.send
    monkeypatch.setattr(m.chain, "send", lambda c, fn, *a: sent.append((fn, a[0])) or send(c, fn, *a))
    settle(m.points, 0, {A: 50_000_000, B: 1})
    settle(m.points, 1, {A: 0, B: 0})  # a day without points needs no transaction
    m.run()
    m.run()
    assert sent == [("mintDay", 0)] and balance(m, A) == 50_000 * E18 and balance(m, B) == E18 // 1000

    # A new process that remembers nothing asks the contract.
    m._done.clear()
    settle(m.points, 2, {A: 250_500, B: 7})
    m.run()
    assert sent == [("mintDay", 0), ("mintDay", 2)] and balance(m, A) == 50_250 * E18 + E18 // 2

    # A lost stake: the chain itself has to say so before the contract takes anything.
    m.points.store.run("INSERT INTO point_miners VALUES (?,1)", A)
    with pytest.raises(ChainError):
        m.run()
    assert balance(m, A) != 0
    registry = m.chain.addresses["MinerRegistry"]
    disputes = m.chain.addresses["DisputeManager"]
    rpc = m.chain._w3s[0].provider.make_request
    rpc("anvil_impersonateAccount", [disputes])
    rpc("anvil_setBalance", [disputes, hex(E18)])
    data = m.chain._contracts[0]["MinerRegistry"].functions.slashAll(m.chain._w3s[0].to_checksum_address(A), b"\x01" * 32, m.chain._w3s[0].to_checksum_address(disputes)).build_transaction({"from": m.chain._w3s[0].to_checksum_address(disputes), "gas": 500_000})["data"]
    m.chain._w3s[0].eth.wait_for_transaction_receipt(m.chain._w3s[0].eth.send_transaction({"from": m.chain._w3s[0].to_checksum_address(disputes), "to": m.chain._w3s[0].to_checksum_address(registry), "data": data, "gas": 500_000}))
    m.run()
    assert balance(m, A) == 0 and sent[-1] == ("forfeit", m.chain._w3s[0].to_checksum_address(A))
    count = len(sent)
    m.run()
    assert len(sent) == count


def test_a_contract_of_another_programme_is_refused(minting):
    m, deploy = minting
    other = Minting(deploy(m.points.start + DAY), m.chain, m.points)
    settle(m.points, 0, {A: 1})
    with pytest.raises(ChainError, match="start is"):
        other.run()


def test_the_setting_needs_the_programme(net, tmp_path):
    env = {"CHAIN_ID": "31337", "EVIDENCE_URL": "http://evidence.test", "AUDITOR_KEY": OPERATOR_KEY, "DATA_DIR": str(tmp_path), **net.env, "TEST_TOKEN_ADDRESS": "0x" + "11" * 20}
    with pytest.raises(ConfigError, match="needs POINTS_START"):
        load_settings(env)
    assert load_settings({**env, "POINTS_START": "2027-01-31"}).TEST_TOKEN_ADDRESS
