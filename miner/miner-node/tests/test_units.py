"""Redeemed compute units against the real contracts on a private anvil. Skipped without the Foundry tools."""

import pytest
from conftest import BUYER, E18, MINER, OTHER_KEY, Network
from eth_utils import to_checksum_address

from infer_miner import protocol as p
from infer_miner.chain import ChainError
from infer_miner.units import MARGIN_SECONDS, OPEN, PROVEN

DAY = 86400
PRICE, BOND, UNITS = 3 * E18, 2 * E18, 4
DELIVERED, FAILED = 2, 3
REQUEST = {"model": "infer-ref-a", "messages": [{"role": "user", "content": "What is a miner?"}], "max_tokens": 64}


class UnitsNetwork(Network):
    def reserve(self, miner, tokens_per_unit=10, seller=None) -> int:
        """The seller offers units and the buyer takes all of them."""
        seller = seller or miner.chain
        seller.ensure_allowance("ComputeUnits", BOND * UNITS)
        now = seller.now()
        seller.send("ComputeUnits", "createReservation", p.bytes32(miner.model.model_hash), 2 * miner.model.parameters * tokens_per_unit, now + 5, now + 20 * DAY, PRICE, BOND, UNITS)
        reservation = seller.call("ComputeUnits", "reservationCount")
        self.buyer.ensure_allowance("ComputeUnits", PRICE * UNITS)
        self.buyer.send("ComputeUnits", "buy", reservation, UNITS)
        self.advance(10)
        return reservation

    def redeem(self, reservation: int, request=REQUEST, units=1) -> str:
        self.buyer.send("ComputeUnits", "redeem", reservation, units, p.bytes32(p.canonical_hash(p.to_wire(request))))
        return self._created("ComputeUnits", "UnitsRedeemed")["redemptionId"]

    def redemption(self, redemption_id: str) -> tuple:
        return self.buyer.call("ComputeUnits", "redemptionOf", p.bytes32(redemption_id))

    def state(self, redemption_id: str) -> int:
        return self.redemption(redemption_id)[5]


@pytest.fixture
def network_type():
    return UnitsNetwork


def poll(miner) -> None:
    """One pass over every job, failing on errors that a job would only log."""
    miner.worker.ticker.run_once()
    assert not miner.worker.ticker.errors


def restart(miner) -> None:
    miner.engine.journal.close()
    miner.start()


def record(miner) -> dict:
    [r] = miner.engine.journal.redemptions()
    return r


def ask(miner, session, text="What is a miner?"):
    r = miner.turn(text, kind="sessions", work=session)
    assert r.status_code == 200, r.text
    return r.json()


def test_a_redemption_is_served_proven_and_paid_without_any_help(net):
    miner = net.miner(COSIGN_WAIT_SECONDS="0")
    redemption = net.redeem(net.reserve(miner))
    session = net.request_session(miner, REQUEST, fee=1, tokens=10)  # the units paid for it, so the fee is a formality
    poll(miner)
    assert miner.chain.session(session).status == "Accepted" and record(miner)["session_id"] == session
    restart(miner)
    # The fee of 1 would buy a single token.
    assert ask(miner, session)["usage"]["total_tokens"] >= 10
    poll(miner)
    assert net.state(redemption) == PROVEN and record(miner)["status"] == "proven"
    assert net.buyer.now() < net.redemption(redemption)[4] - MARGIN_SECONDS
    restart(miner)
    before = net.balance(miner.chain)
    poll(miner)
    assert net.state(redemption) == PROVEN and net.balance(miner.chain) == before  # the challenge window is respected
    net.advance(net.buyer.call("ProofRegistry", "challengeDeadlineOf", p.bytes32(session)) - net.buyer.now() + 60)
    miner.worker.units.settle_deliveries()
    assert net.state(redemption) == DELIVERED and record(miner)["status"] == "delivered"
    assert net.balance(miner.chain) - before == PRICE + BOND


def test_a_crash_after_sending_the_proof_does_not_send_it_twice(net):
    miner = net.miner(COSIGN_WAIT_SECONDS="0")
    redemption = net.redeem(net.reserve(miner))
    session = net.request_session(miner, REQUEST, fee=1, tokens=10)
    poll(miner)
    ask(miner, session)
    miner.worker.units._record = lambda *_: (_ for _ in ()).throw(KeyboardInterrupt)
    with pytest.raises(KeyboardInterrupt):
        poll(miner)
    assert net.state(redemption) == PROVEN and record(miner)["status"] == "open"
    restart(miner)
    nonce = net.rpc("eth_getTransactionCount", MINER, "latest")
    miner.worker.units.prove_deliveries()
    assert record(miner)["status"] == "proven" and net.rpc("eth_getTransactionCount", MINER, "latest") == nonce


def test_a_crash_between_binding_and_accepting_is_made_up_for(net):
    miner = net.miner()
    net.redeem(net.reserve(miner))
    session = net.request_session(miner, REQUEST, fee=1, tokens=10)
    miner.worker.units.scan_events()
    miner.worker.scan_events()
    send = miner.chain.send
    miner.chain.send = lambda *_: (_ for _ in ()).throw(ChainError("could not be sent"))
    with pytest.raises(ChainError):
        miner.worker.accept_requests()
    miner.chain.send = send
    restart(miner)
    miner.worker.accept_requests()  # without reading the event again
    assert miner.chain.session(session).status == "Accepted" and record(miner)["session_id"] == session


def test_a_failed_proof_is_repeated_even_past_the_deadline(net):
    miner = net.miner(COSIGN_WAIT_SECONDS="0")
    redemption = net.redeem(net.reserve(miner))
    session = net.request_session(miner, REQUEST, fee=1, tokens=10)
    poll(miner)
    ask(miner, session)
    send = miner.chain.send

    def flaky(contract, fn, *args):
        if fn == "proveDelivery":
            raise ChainError("ComputeUnits.proveDelivery could not be sent: ConnectionError")
        return send(contract, fn, *args)

    miner.chain.send = flaky
    miner.worker.ticker.run_once()
    assert list(miner.worker.ticker.errors) == ["units"] and net.state(redemption) == OPEN
    net.advance(DAY + 60)
    miner.chain.send = send
    miner.worker.units.prove_deliveries()
    assert net.state(redemption) == PROVEN


def test_a_session_posted_before_the_redemption_is_reconsidered(net):
    miner = net.miner()
    reservation = net.reserve(miner)
    session = net.request_session(miner, REQUEST, fee=1, tokens=10)
    poll(miner)
    assert miner.chain.session(session).status == "Requested"  # nobody works for that fee
    restart(miner)
    net.redeem(reservation)
    poll(miner)
    assert miner.chain.session(session).status == "Accepted" and record(miner)["session_id"] == session
    # The same request posted again is not covered by the units a second time.
    again = net.request_session(miner, REQUEST, fee=1, tokens=10)
    poll(miner)
    assert miner.chain.session(again).status == "Requested"


def test_an_accepted_session_is_linked_to_a_later_redemption(net):
    miner = net.miner(COSIGN_WAIT_SECONDS="0")
    reservation = net.reserve(miner)
    session = net.request_session(miner, REQUEST, tokens=10)
    poll(miner)
    assert miner.chain.session(session).status == "Accepted"
    redemption = net.redeem(reservation)
    ask(miner, session)
    poll(miner)
    assert net.state(redemption) == PROVEN


def test_several_turns_deliver_the_compute(net):
    miner = net.miner(COSIGN_WAIT_SECONDS="0", ACCEPT_SESSIONS="off")
    redemption = net.redeem(net.reserve(miner, tokens_per_unit=75), units=2)
    unpaid = net.request_session(miner, {**REQUEST, "seed": 9})
    session = net.request_session(miner, REQUEST, fee=1, tokens=150)
    poll(miner)
    assert miner.chain.session(unpaid).status == "Requested" and miner.chain.session(session).status == "Accepted"
    used = ask(miner, session)["usage"]["total_tokens"]
    turns = 1
    while used < 150:
        poll(miner)
        assert miner.chain.session(session).status == "Accepted"  # submitting now would end the session short of the compute
        used += ask(miner, session, f"What is {turns} plus {turns}?")["usage"]["total_tokens"]
        turns += 1
    assert turns > 1
    r = miner.turn("One more", kind="sessions", work=session)
    assert (r.status_code, r.json()["error"]["code"]) == (402, "payment_required")
    poll(miner)
    assert net.state(redemption) == PROVEN


def test_unfinished_compute_is_submitted_in_time_but_never_proven(net):
    miner = net.miner(COSIGN_WAIT_SECONDS="0")
    redemption = net.redeem(net.reserve(miner, tokens_per_unit=150))
    session = net.request_session(miner, REQUEST, fee=1, tokens=150)
    poll(miner)
    ask(miner, session)
    submit_by, _ = miner.chain.call("SessionEscrow", "deadlinesOf", p.bytes32(session))
    net.advance(submit_by - miner.chain.now() - 100)
    poll(miner)
    assert miner.chain.session(session).status == "Submitted" and net.state(redemption) == OPEN
    poll(miner)
    assert record(miner)["session_id"] is None  # another session may still deliver it
    net.advance(DAY + MARGIN_SECONDS)
    net.challenger.send("ComputeUnits", "claimRefund", p.bytes32(redemption))
    miner.worker.units.prove_deliveries()
    assert net.state(redemption) == FAILED and record(miner)["status"] == "failed"


def test_a_redemption_without_a_session_ends(net):
    miner = net.miner()
    net.redeem(net.reserve(miner))
    poll(miner)
    net.advance(DAY + MARGIN_SECONDS + 60)
    miner.worker.units.prove_deliveries()
    assert record(miner)["status"] == "missed"


def test_redemptions_of_another_miner_are_ignored(net):
    miner, other = net.miner(), net.wallet(OTHER_KEY)
    stake = other.call("MinerRegistry", "requiredStake", 0)
    other.ensure_allowance("MinerRegistry", stake)
    other.send("MinerRegistry", "register", "http://127.0.0.1:10", [(p.bytes32(miner.model.model_hash), miner.model.model_id, 1, 1)], 0, 0, stake)
    net.redeem(net.reserve(miner, seller=other))
    session = net.request_session(miner, REQUEST, fee=1, tokens=10, preferred=to_checksum_address(p.ZERO_ADDRESS))
    poll(miner)
    assert not miner.engine.journal.redemptions() and miner.chain.session(session).status == "Requested"


def test_a_lost_journal_finds_the_open_proof_again(net, tmp_path):
    miner = net.miner(COSIGN_WAIT_SECONDS="0")
    redemption = net.redeem(net.reserve(miner))
    session = net.request_session(miner, REQUEST, fee=1, tokens=10)
    poll(miner)
    ask(miner, session)
    poll(miner)
    miner.engine.journal.close()
    miner.settings = miner.settings.model_copy(update={"DATA_DIR": tmp_path / "new"})
    miner.start()
    miner.worker.units.scan_events()
    r = record(miner)
    assert (r["redemption_id"], r["holder"], r["status"], r["session_id"]) == (redemption, BUYER, "proven", session)
