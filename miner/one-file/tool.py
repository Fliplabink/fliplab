"""Short jobs of the one-file miner that need the installed Python: the wallet and the chain. Prints one line of JSON.

    tool.py key FILE            makes the key file if it is missing; its address
    tool.py look FILE [OWNER]   balances, stake and state of the miner. OWNER: the main wallet, which holds the stake in an account
    tool.py leave FILE          starts unstaking
    tool.py withdraw FILE       takes the stake out once no job and no dispute is open

The last three need CHAIN_ID, RPC_URL and DEPLOYMENTS_JSON.
"""

import json
import os
import secrets
import sys
from pathlib import Path

from eth_account import Account
from eth_utils import to_checksum_address


def main(command: str, file: str, owner: str = "") -> dict:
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
    miner = address
    if owner:
        account = chain.account_of(owner)
        if account is None:
            return {"address": address, "account": None, "eth": eth(chain, address), "tokens": "0", "needStake": str(chain.call("MinerRegistry", "requiredStake", 0)), "state": "None", "now": chain.now()}
        chain.use_owner(owner)
        miner = to_checksum_address(account)
    registry = lambda name, *args: chain.call("MinerRegistry", name, *args)  # noqa: E731
    return {
        "address": address, "account": miner if owner else None, "stakeWaiting": bool(owner) and chain.call("MinerAccount", "stakeWaiting"), "eth": eth(chain, address), "tokens": str(chain.call("InferenceToken", "balanceOf", miner)),
        "needStake": str(registry("requiredStake", 0)), "state": MINER_STATE[registry("stateOf", miner)], "stake": str(registry("stakeOf", miner)),
        "openWork": registry("activeWorkOf", miner), "openDisputes": registry("openDisputesOf", miner), "withdrawableAt": registry("withdrawableAtOf", miner), "now": chain.now(),
    }


def eth(chain, address: str) -> str:
    return str(chain._with_fallback(lambda w, _: w.eth.get_balance(address)))


if __name__ == "__main__":
    try:
        print(json.dumps(main(*sys.argv[1:4])))
    except Exception as e:  # noqa: BLE001 - one line for the caller; it holds neither the key nor an address of an RPC
        from infer_miner.chain import ChainError

        print(json.dumps({"error": str(e) if isinstance(e, ChainError) else type(e).__name__}))
        raise SystemExit(1) from None
