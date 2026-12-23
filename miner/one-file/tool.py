"""Short jobs of the one-file miner that need the installed Python: the wallet and the chain. Prints one line of JSON.

    tool.py key FILE            makes the key file if it is missing; its address
    tool.py look FILE           balances, stake and state of the miner
    tool.py leave FILE          starts unstaking
    tool.py withdraw FILE       takes the stake out once the waiting time is over

The last three need CHAIN_ID, RPC_URL and DEPLOYMENTS_JSON.
"""

import json
import os
import secrets
import sys
from pathlib import Path

from eth_account import Account


def main(command: str, file: str) -> dict:
    path = Path(file)
    if command == "key" and not path.exists():
        with open(os.open(path.with_name(path.name + ".new"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            f.write("0x" + secrets.token_hex(32) + "\n")
        os.replace(path.with_name(path.name + ".new"), path)
    key = path.read_text().strip()
    address = Account.from_key(key).address
    if command == "key":
        return {"address": address}
    from infer_miner.chain import MINER_STATE, Chain
    from infer_miner.config import load_deployment

    chain = Chain(os.environ["RPC_URL"], int(os.environ["CHAIN_ID"]), load_deployment(os.environ["DEPLOYMENTS_JSON"]), key)
    chain.check_chain_id()
    if command == "leave":
        return {"tx": chain.send("MinerRegistry", "requestUnstake")}
    if command == "withdraw":
        return {"tx": chain.send("MinerRegistry", "withdrawStake")}
    if command != "look":
        raise SystemExit(__doc__)
    registry = lambda name, *args: chain.call("MinerRegistry", name, *args)  # noqa: E731
    return {
        "address": address, "eth": str(chain._with_fallback(lambda w, _: w.eth.get_balance(address))), "tokens": str(chain.call("InferenceToken", "balanceOf", address)),
        "needStake": str(registry("requiredStake", 0)), "state": MINER_STATE[registry("stateOf", address)], "stake": str(registry("stakeOf", address)),
        "openWork": registry("activeWorkOf", address), "openDisputes": registry("openDisputesOf", address), "withdrawableAt": registry("withdrawableAtOf", address), "now": chain.now(),
    }


if __name__ == "__main__":
    try:
        print(json.dumps(main(*sys.argv[1:3])))
    except Exception as e:  # noqa: BLE001 - one line for the caller; it holds neither the key nor an address of an RPC
        from infer_miner.chain import ChainError

        print(json.dumps({"error": str(e) if isinstance(e, ChainError) else type(e).__name__}))
        raise SystemExit(1) from None
