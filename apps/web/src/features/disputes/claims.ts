import type { ClaimName } from "@infer/protocol";

/** What a person can claim. A failed audit opens its own dispute. */
export const claims: { id: Exclude<ClaimName, "FailedAudit">; help: string }[] = [
  { id: "WrongModel", help: "The answer came from different or cut-down weights." },
  { id: "BadFingerprint", help: "The recorded activations do not fit this model and input." },
  { id: "BadTranscript", help: "The recorded messages, token counts or amounts are not what was exchanged." },
  { id: "EvidenceUnavailable", help: "Neither the miner nor the evidence store serves matching content." },
];
