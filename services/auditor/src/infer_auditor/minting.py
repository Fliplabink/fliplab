"""Puts the shares of points.py into the token contract of the programme (EarlyMinerToken.sol), one transaction for each day.

The contract is the memory: it says which days are done, so a restart or a lost reply can never mint a day twice.
"""

from __future__ import annotations

import logging

from eth_utils import to_checksum_address
from infer_miner.chain import MINER_STATE, Chain, ChainError

from .points import DAILY, DAYS, PER_MINER, Points

log = logging.getLogger("infer.points")

CONTRACT = "EarlyMinerToken"
#: The contract counts in 10**-18, points.py in thousandths.
UNIT = 10**15


def _function(name: str, inputs: str, output: str | None) -> dict:
    return {
        "type": "function", "name": name, "stateMutability": "view" if output else "nonpayable",
        "inputs": [{"name": f"a{i}", "type": t} for i, t in enumerate(inputs.split(","))] if inputs else [], "outputs": [{"name": "", "type": output}] if output else [],
    }


ABI = [
    _function("start", "", "uint256"), _function("DAYS", "", "uint256"), _function("MAX_PER_DAY", "", "uint256"), _function("MAX_PER_MINER_AND_DAY", "", "uint256"),
    _function("registry", "", "address"), _function("distributor", "", "address"), _function("dayMinted", "uint256", "bool"), _function("balanceOf", "address", "uint256"),
    _function("mintDay", "uint256,address[],uint256[]", None), _function("forfeit", "address", None),
]


class Minting:
    def __init__(self, address: str, chain: Chain, points: Points):
        self.chain, self.points, self._checked = chain, points, False
        self._done: set[int] = set()
        # The same Chain object sends every transaction of this key, so that two threads never use one nonce.
        address = to_checksum_address(address)
        chain.addresses[CONTRACT] = address.lower()
        points.token = address
        for w, contracts in zip(chain._w3s, chain._contracts):  # noqa: SLF001
            contracts[CONTRACT] = w.eth.contract(address=address, abi=ABI)

    def _call(self, fn: str, *args):
        return self.chain.call(CONTRACT, fn, *args)

    def _check(self) -> None:
        """The contract must belong to this programme, this network and this key."""
        if self._checked:
            return
        expected = {
            "start": self.points.start, "DAYS": DAYS, "MAX_PER_DAY": DAILY * UNIT, "MAX_PER_MINER_AND_DAY": PER_MINER * UNIT,
            "registry": to_checksum_address(self.chain.addresses["MinerRegistry"]), "distributor": to_checksum_address(self.chain.address),
        }
        for fn, value in expected.items():
            if (found := self._call(fn)) != value:
                raise ChainError(f"TEST_TOKEN_ADDRESS: {fn} is {found}, expected {value}")
        self._checked = True

    def _ejected(self, miner: str) -> bool:
        return MINER_STATE[self.chain.call("MinerRegistry", "stateOf", to_checksum_address(miner))] == "Ejected"

    def run(self) -> None:
        self._check()
        store = self.points.store
        for day in [r["day"] for r in store.rows("SELECT day FROM point_settled WHERE points>0 ORDER BY day")]:
            if day in self._done:
                continue
            if not self._call("dayMinted", day):
                rows = [r for r in store.rows("SELECT miner, points FROM point_days WHERE day=? AND points>0 ORDER BY miner", day) if not self._ejected(r["miner"])]
                if rows:
                    self.chain.send(CONTRACT, "mintDay", day, [to_checksum_address(r["miner"]) for r in rows], [r["points"] * UNIT for r in rows])
                    log.info("day %s: minted for %s miners", day + 1, len(rows))
            self._done.add(day)
        for r in store.rows("SELECT miner FROM point_miners WHERE ejected=1 AND miner IN (SELECT miner FROM point_days WHERE points>0) ORDER BY miner"):
            miner = to_checksum_address(r["miner"])
            if self._call("balanceOf", miner):
                self.chain.send(CONTRACT, "forfeit", miner)
                log.info("took the balance of %s, which has lost its stake", miner)
