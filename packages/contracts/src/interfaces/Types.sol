// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// Shared types. FROZEN: every contract, SDK, service and the web app encode against these.

enum Tier { SOFT, HARD }
enum MinerState { None, Active, Unstaking, Ejected }
enum SessionStatus { None, Requested, Accepted, Submitted, Settled, Refunded, Cancelled }
enum ChannelStatus { None, Open, Closing, Settled, Refunded }
enum DisputeStatus { None, AwaitingResponse, Bisecting, AwaitingVerdict, VerdictPending, Resolved }
enum Verdict { None, Fraud, Frivolous }
enum Claim { WrongModel, BadFingerprint, BadTranscript, EvidenceUnavailable, FailedAudit }

struct ModelListing {
    bytes32 modelHash;     // hash of the pinned weights
    string modelId;        // human-readable id, max 100 bytes
    uint256 priceInPerM;   // token units per 1M input tokens
    uint256 priceOutPerM;  // token units per 1M output tokens
}

struct SessionRequest {
    bytes32 modelHash;
    uint32 maxLatencyMs;
    uint256 flops;
    bool confidential;
    uint256 fee;
    address agent;            // must equal msg.sender (postRequest) or the SpendVault owner (postRequestFor)
    address preferredMiner;   // address(0) = any capable miner
    uint64 acceptDeadline;
    bytes32 requestCommitment;
}

/// Everything recorded about finished work, for a session or a channel.
struct WorkResult {
    bytes32 transcriptRoot;
    bytes32 fingerprintCommitment; // Merkle root of per-turn fingerprintHash leaves (SPEC section 3)
    bytes32 evidenceHash;          // sha256 of the evidence bundle bytes
    uint32 turns;
    uint64 inputTokens;
    uint64 outputTokens;
    uint256 flopsUsed;
}

struct ChannelState {
    bytes32 channelId;
    uint256 nonce;
    uint256 cumulativeAmount;
    bytes32 transcriptRoot;
    uint32 turnCount;
}

/// Preimage of a transcript leaf, in the exact order hashed.
struct TranscriptEntry {
    bytes32 sessionId;
    uint256 turnIndex;
    bytes32 requestHash;    // keccak256(requestBytes)
    bytes32 responseHash;   // keccak256(responseBytes)
    bytes32 fingerprintHash;// keccak256(fingerprint bytes of the turn)
    uint256 inputTokens;
    uint256 outputTokens;
    uint256 cumulativeAmount;
    address miner;
    address agent;
}
