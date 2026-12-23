"""The one place where the node and the auditor import protocol encodings (packages/protocol/SPEC.md)."""

from __future__ import annotations

from typing import Mapping

from eth_account.messages import SignableMessage, encode_typed_data
from eth_utils import to_checksum_address
from infer_sdk.encoding import (  # noqa: F401
    DOMAIN_NAMES, ZERO_ADDRESS, ZERO_HASH, ChannelState, Eip712Context, EvidenceReport, TranscriptEntry, VerdictData, WorkResult,
    audit_dispute_id, build_evidence, bytes32, canonical_hash, canonical_json, channel_close_message, channel_state_message, digest,
    estimate_flops, evidence_entries, fingerprint_commitment, fingerprint_hash, keccak, loads_json, merkle_proof, parse_evidence, prefix_root, signed_by_key,
    recover, request_auth_message, request_hash, response_hash, session_result_message, sha256_hex, sign, to_bytes, to_hex, to_wire,
    transcript_leaf, transcript_leaf_message, transcript_root, turn_cost, turn_request, turn_response, unavailable_message,
    upload_message, verdict_message, verify_evidence,
)

CLAIMS = ("WrongModel", "BadFingerprint", "BadTranscript", "EvidenceUnavailable", "FailedAudit")
FRAUD, FRIVOLOUS = 1, 2


def heartbeat_message(ctx: Eip712Context, miner: str, load: int, sent_at: int) -> SignableMessage:
    """Heartbeat reported to the gateway only; it never goes on-chain (services/gateway)."""
    return encode_typed_data(
        domain_data={"name": DOMAIN_NAMES["gateway"], "version": "1", "chainId": ctx.chain_id, "verifyingContract": to_checksum_address(ctx.contract)},
        message_types={"Heartbeat": [{"name": "miner", "type": "address"}, {"name": "load", "type": "uint256"}, {"name": "sentAt", "type": "uint64"}]},
        message_data={"miner": to_checksum_address(miner), "load": load, "sentAt": sent_at},
    )


def entry_for_turn(work_id: str, turn: Mapping, miner: str, agent: str) -> TranscriptEntry:
    """`turn`: {turnIndex, request, response, fingerprints: bytes, inputTokens, outputTokens, cumulativeAmount}."""
    return TranscriptEntry(
        work_id.lower(), turn["turnIndex"], request_hash(turn["request"]), response_hash(turn["response"]), fingerprint_hash(turn["fingerprints"]),
        turn["inputTokens"], turn["outputTokens"], int(turn["cumulativeAmount"]), miner.lower(), agent.lower(),
    )
