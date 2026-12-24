"""A miner whose stake belongs to another wallet (MinerAccounts.sol), with the real contracts on a private chain."""

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest
from conftest import BUYER_KEY, E18, MINER_KEY, NEXT_KEY, OTHER_KEY, OWNER, OWNER_KEY, ChainNode, make_env
from eth_account import Account
from eth_utils import to_checksum_address
from infer_sdk.client import Contracts
from infer_sdk.encoding import verify_evidence

from infer_miner import protocol as p
from infer_miner.chain import ChainError
from infer_miner.config import ConfigError, Settings, load
from infer_miner.relay import endpoint

ROOT = Path(__file__).resolve().parents[3]
TOOL = ROOT / "miner/one-file/tool.py"
SOURCES = os.pathsep.join(str(ROOT / x) for x in ("miner/miner-node/src", "packages/sdk-py/src"))
KEY, NEXT = Account.from_key(MINER_KEY).address, Account.from_key(NEXT_KEY).address


@pytest.fixture
def owned(net):
    """(the owner's wallet, the miner), registered."""
    owner = net.open_account()
    miner = net.miner(OWNER_WALLET=OWNER)
    return owner, miner


def replace_key(net, owner, miner, key=NEXT_KEY):
    net.as_owner(owner, miner.chain.address, "setOperator", Account.from_key(key).address)


def again(net, key=NEXT_KEY):
    """The same folder, with the new key of the owner's miner."""
    return ChainNode(net, net.path / "miner", OWNER_WALLET=OWNER, MINER_PRIVATE_KEY=key)


def finish(net, miner, work):
    """To the end of the time in which the work can be challenged, then the pay is taken out."""
    net.advance(miner.chain.call("EarningsVault", "earningOf", p.bytes32(work))[4] - miner.chain.now() + 1)
    miner.worker.withdraw_earnings()


def test_the_stake_and_the_pay_belong_to_the_owner(net, owned):
    owner, miner = owned
    account = to_checksum_address(miner.chain.address)
    assert miner.chain.address == miner.client.get("/info").json()["miner"] != KEY.lower() and miner.chain.sender == KEY.lower()
    assert owner.call("MinerRegistry", "stakeOf", account) == owner.call("MinerRegistry", "requiredStake", 0) and owner.call("MinerRegistry", "stakeOf", KEY) == 0
    assert miner.worker.register() == "already registered"
    miner.settings = miner.worker.s = miner.settings.model_copy(update={"PUBLIC_ENDPOINT": "http://127.0.0.1:10"})
    assert miner.worker.register() == "updated endpoint or capacity"
    miner.worker.heartbeat()

    channel = net.serve_channel(miner)
    request = {"model": miner.model.model_id, "messages": [{"role": "user", "content": "What is a stake?"}], "max_tokens": 32}
    session = net.request_session(miner, request)
    miner.worker.scan_events()
    miner.worker.accept_requests()
    assert miner.chain.session(session).miner == miner.chain.address
    assert miner.client.post(f"/sessions/{session}/turns", json={"request": request, "auth": miner.auth(request, session)}).status_code == 200
    miner.engine.submit_session(session)
    miner.worker.scan_events()
    for work in (channel, session):
        proof = miner.chain.proof(work)
        report = verify_evidence(net.evidence.blobs[proof.result.evidence_hash[2:]], result=proof.result, work_id=work, miner=miner.chain.address)
        assert proof.miner == miner.chain.address and report.ok, report.problems

    before, keys = net.balance(owner), net.balance(net.wallet(MINER_KEY))
    finish(net, miner, channel)
    pay = net.balance(owner) - before
    assert pay > 0 and net.balance(net.wallet(MINER_KEY)) == keys and miner.chain.call("InferenceToken", "balanceOf", account) == 0
    # The pay that somebody else has taken out of the vault, or that a stopped node left in the account, follows later.
    net.operator.send("InferenceToken", "transfer", account, E18)
    miner.worker.withdraw_earnings()
    assert net.balance(owner) == before + pay + E18
    net.operator.send("InferenceToken", "transfer", account, 1)
    miner.worker.withdraw_earnings()
    assert miner.chain.call("InferenceToken", "balanceOf", account) == 1  # crumbs are not worth a fee

    # Leaving is the owner's business. The node goes on with open work and registers nothing.
    net.as_owner(owner, account, "requestUnstake")
    assert miner.worker.register().startswith("leaving")


def test_leaving_and_staking_again(net, owned):
    owner, miner = owned
    account = to_checksum_address(miner.chain.address)
    net.as_owner(owner, account, "requestUnstake")
    net.advance(owner.call("MinerRegistry", "withdrawableAtOf", account) - owner.now() + 1)
    before, sent = net.balance(owner), []
    net.as_owner(owner, account, "withdraw")
    stake = net.balance(owner) - before
    assert stake >= owner.call("MinerRegistry", "requiredStake", 0)
    # Without a stake the node sends nothing. Pay that comes later still goes to the owner.
    send = miner.chain.send
    miner.chain.send = lambda *a: sent.append(a) or send(*a)
    with pytest.raises(ChainError, match="taken the stake back"):
        miner.worker.register()
    assert not sent
    net.operator.send("InferenceToken", "transfer", account, E18)
    miner.worker.withdraw_earnings()
    assert net.balance(owner) == before + stake + E18
    net.as_owner(owner, net.deployment.contracts["InferenceToken"], "approve", account, stake, abi="InferenceToken")
    net.as_owner(owner, account, "restake", stake)
    net.operator.send("InferenceToken", "transfer", account, E18)
    miner.worker.withdraw_earnings()  # a stake that waits is not pay
    assert net.balance(owner) == before + E18
    assert miner.worker.register() == "registered" and owner.call("MinerRegistry", "stakeOf", account) == stake + E18


@pytest.mark.parametrize("with_owner", [True, False])
def test_unused_channels_go_back_when_the_miner_leaves(net, with_owner):
    owner = net.open_account() if with_owner else None
    miner = net.miner(**({"OWNER_WALLET": OWNER} if with_owner else {}))
    me = to_checksum_address(miner.chain.address)
    unused, worked = net.open_channel(miner), net.open_channel(miner)
    asked = miner.turn("What is a miner?", work=worked)
    assert asked.status_code == 200
    miner.worker.scan_events()
    miner.worker.release_unused_channels()
    assert miner.chain.channel(unused).status == "Open"  # only when the miner leaves
    if with_owner:
        net.as_owner(owner, me, "requestUnstake")
    else:
        miner.chain.send("MinerRegistry", "requestUnstake")
    before = net.balance(net.buyer)
    miner.engine._lock_work(unused)  # a first question is being answered right now
    miner.worker.release_unused_channels()
    assert miner.chain.channel(unused).status == "Open"
    miner.engine._unlock_work(unused)
    miner.worker.release_unused_channels()
    assert miner.chain.channel(unused).status == "Refunded" and miner.chain.channel(worked).status == "Open"
    assert net.balance(net.buyer) - before == 10 * E18 and miner.chain.call("MinerRegistry", "activeWorkOf", me) == 1
    assert miner.engine.journal.opened_channels() == [worked]
    # The buyer signs for the answer: now there is pay to take, long before the channel would end.
    state = miner.sign_state(asked.json()["infer"]["nextState"])
    assert miner.client.post(f"/channels/{worked}/state", json=state).status_code == 204
    miner.worker.settle_channels()
    c = miner.chain.channel(worked)
    assert c.status == "Closing" and c.cumulative_amount == int(state["state"]["cumulativeAmount"]) > 0


def test_the_mining_key_cannot_touch_the_stake(net, owned):
    owner, miner = owned
    for call in (("MinerRegistry", "requestUnstake"), ("MinerRegistry", "withdrawStake"), ("MinerRegistry", "addStake", 1), ("InferenceToken", "approve", KEY, 1), ("InferenceToken", "transfer", KEY, 1)):
        with pytest.raises(ChainError, match="owner of the stake"):
            miner.chain.send(*call)
    # The same without this program's own refusal: the contract decides, and its errors can be read.
    account, token, registry = miner.chain.address, miner.chain._contracts[0]["InferenceToken"], miner.chain._contracts[0]["MinerRegistry"]
    for contract, fn, args in ((token, "transfer", (KEY, 1)), (token, "approve", (KEY, 1)), (registry, "requestUnstake", ())):
        with pytest.raises(ChainError) as e:
            miner.chain.send("MinerAccount", "execute", contract.address, contract.functions[fn](*args)._encode_transaction_data())
        assert e.value.name == "NotAllowed"
    for fn, args in (("withdraw", ()), ("setOperator", (NEXT,)), ("requestUnstake", ()), ("addStake", (1,))):
        with pytest.raises(ChainError) as e:
            miner.chain.send("MinerAccount", fn, *args)
        assert e.value.name == "OnlyOwner", fn
    with pytest.raises(ChainError) as e:  # an error of the contract behind the account
        miner.chain.send("SessionEscrow", "accept", p.bytes32("0x" + "77" * 32))
    assert e.value.name not in (None, "NotAllowed")
    assert account == owner.call("MinerAccounts", "accountOf", OWNER, KEY).lower()


def test_a_replaced_key_stops_and_the_new_one_finishes_the_work(net, owned):
    owner, miner = owned
    channel, state = net.open_channel(miner), None
    for question in ("What is a miner?", "What is a stake?"):
        r = miner.turn(question, work=channel, state=state)
        state = miner.sign_state(r.json()["infer"]["nextState"])
    # Closed with the signature of the old key, which nobody has sent yet.
    old = miner.client.post(f"/channels/{channel}/close", json=state).json()["minerSig"]
    stopped = []
    miner.worker.on_replaced = lambda: stopped.append(True)
    miner.worker.check_key()
    replace_key(net, owner, miner)
    message = p.channel_state_message(miner.chain.ctx("ComputeChannel"), p.ChannelState.from_json(state["state"]))
    assert not miner.chain.verify_signature(miner.chain.address, message, p.sign(message, MINER_KEY)) and miner.chain.verify_signature(miner.chain.address, message, p.sign(message, NEXT_KEY))
    miner.worker.check_key()
    assert not stopped
    with pytest.raises(ChainError, match="another mining key"):
        miner.worker.check_key()
    assert stopped
    with pytest.raises(ChainError) as e:
        miner.chain.send("MinerRegistry", "heartbeat", 0)
    assert e.value.name == "OnlyOperator"
    with pytest.raises(ChainError, match="has not authorized"):
        again(net, MINER_KEY)

    new = again(net)
    assert new.chain.address == miner.chain.address and new.worker.register() == "already registered"
    assert new.engine.journal.work(channel)["close_sig"] == old
    new.worker.settle_channels()
    assert new.chain.channel(channel).status == "Settled"

    # A question about work of the old key is answered with the new one.
    bond = net.challenger.call("DisputeManager", "challengeBond")
    net.challenger.ensure_allowance("DisputeManager", bond)
    net.challenger.send("DisputeManager", "openDispute", p.bytes32(channel), 1, p.CLAIMS.index("BadTranscript"), bond)
    dispute = net._created("DisputeManager", "DisputeOpened")["disputeId"]
    new.worker.scan_events()
    new.worker.answer_disputes()
    assert new.chain.dispute(dispute).status not in ("AwaitingResponse", "None"), new.engine.journal.open_disputes()


def test_the_customers_library_takes_the_accounts_signature(net, owned):
    owner, miner = owned
    contracts = Contracts(rpc_url=net.url, deployment=net.env["DEPLOYMENTS_JSON"])
    message = p.channel_state_message(miner.chain.ctx("ComputeChannel"), p.ChannelState(p.ZERO_HASH, 1, 1, p.ZERO_HASH, 1))
    old, new = p.sign(message, MINER_KEY), p.sign(message, NEXT_KEY)
    assert contracts.signed_by(miner.chain.address, message, old) and contracts.signed_by(KEY, message, old)
    assert not contracts.signed_by(miner.chain.address, message, new) and not contracts.signed_by(KEY, message, new) and not contracts.signed_by(miner.chain.address, message, "0x12")
    assert not contracts.signed_by(net.deployment.contracts["InferenceToken"], message, old)  # a contract that signs nothing
    replace_key(net, owner, miner)
    assert contracts.signed_by(miner.chain.address, message, new) and not contracts.signed_by(miner.chain.address, message, old)


def test_the_program_ends_when_its_key_is_replaced(net):
    owner = net.open_account()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = {**os.environ, "PYTHONPATH": SOURCES, **make_env(net.path / "program"), **net.env, "OWNER_WALLET": OWNER, "HOST": "127.0.0.1", "PORT": str(port), "POLL_SECONDS": "0.2"}
    program = subprocess.Popen([sys.executable, "-m", "infer_miner.cli", "run"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        for _ in range(300):
            try:
                account = httpx.get(f"http://127.0.0.1:{port}/info").json()["miner"]
                break
            except httpx.HTTPError:
                assert program.poll() is None, program.stdout.read()
                time.sleep(0.1)
        assert owner.call("MinerRegistry", "endpointOf", to_checksum_address(account)) == env["PUBLIC_ENDPOINT"]
        net.as_owner(owner, account, "setOperator", NEXT)
        text, _ = program.communicate(timeout=60)
    finally:
        program.kill()
    assert program.returncode == 1 and "authorized another mining key" in text and MINER_KEY[2:] not in text


def test_starting_without_the_owners_permission(net):
    with pytest.raises(ChainError, match="no contract for miner accounts"):
        ChainNode(net, net.path / "miner", OWNER_WALLET=OWNER)
    net.add_accounts()
    with pytest.raises(ChainError, match="has not authorized the mining key"):
        ChainNode(net, net.path / "miner", OWNER_WALLET=OWNER)
    with pytest.raises(ChainError, match="must be another wallet"):
        ChainNode(net, net.path / "miner", OWNER_WALLET=KEY)
    # An account that a stranger opens for this key does not count.
    net.open_account(owner_key=OTHER_KEY)
    with pytest.raises(ChainError, match="has not authorized the mining key"):
        ChainNode(net, net.path / "miner", OWNER_WALLET=OWNER)
    # Without the setting everything is as before, also where the contract exists.
    miner = net.miner()
    assert miner.chain.address == KEY.lower() == miner.chain.sender


def test_the_one_file_miner_sees_the_account(net, tmp_path):
    def look(key=MINER_KEY):
        file = tmp_path / "key"
        file.write_text(key + "\n")
        env = {**os.environ, "PYTHONPATH": SOURCES, "CHAIN_ID": "31337", "RPC_URL": net.url, "DEPLOYMENTS_JSON": net.env["DEPLOYMENTS_JSON"]}
        r = subprocess.run([sys.executable, str(TOOL), "look", str(file), OWNER], env=env, capture_output=True, text=True)
        return json.loads(r.stdout)

    assert "no contract for miner accounts" in look()["error"]
    net.add_accounts()
    seen = look()
    assert (seen["address"], seen["account"], seen["state"], seen["tokens"]) == (KEY, None, "None", "0")
    owner = net.open_account()
    seen = look()
    assert seen["account"] and seen["stakeWaiting"] and seen["state"] == "None" and seen["tokens"] == seen["needStake"]
    miner = net.miner(OWNER_WALLET=OWNER)
    assert look()["account"].lower() == miner.chain.address and look()["state"] == "Active"
    replace_key(net, owner, miner)
    assert look()["account"] is None and look(NEXT_KEY)["state"] == "Active"


def test_settings(tmp_path):
    env = make_env(tmp_path)
    assert load(Settings, env).OWNER_WALLET is None
    for wallet in ("0x1234", OWNER[:-1] + "f", MINER_KEY, OWNER[2:]):
        with pytest.raises(ConfigError, match="OWNER_WALLET") as e:
            load(Settings, {**env, "OWNER_WALLET": wallet})
        assert MINER_KEY[2:] not in str(e.value)
    with pytest.raises(ConfigError, match="MINER_STAKE"):
        load(Settings, {**env, "OWNER_WALLET": OWNER, "MINER_STAKE": "1"})
    del env["PUBLIC_ENDPOINT"]
    s = load(Settings, {**env, "OWNER_WALLET": OWNER.lower(), "RELAY_URL": "https://market.example/", "PORT": "8080"})
    account = "0x" + "ab" * 20
    assert s.with_endpoint(account).PUBLIC_ENDPOINT == endpoint("https://market.example", account)
    s = load(Settings, {**env, "OWNER_WALLET": OWNER, "RELAY_URL": "https://market.example", "PUBLIC_ENDPOINT": "https://miner.example", "PORT": "8080"})
    assert s.with_endpoint(account).PUBLIC_ENDPOINT == "https://miner.example"
