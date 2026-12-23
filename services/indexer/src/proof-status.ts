import type { ProofStatus } from "@infer/protocol";

export type ProofStatusInput = {
  /** null when the work has no recorded proof. */
  challengeDeadline: number | null;
  /** False while a session is Submitted but not paid out yet. */
  settled: boolean;
  auditsPassed: number;
  /** A verifier quorum cleared the work early. */
  clearedEarly: boolean;
  disputes: readonly { status: string; verdict: string }[];
  /** Chain time. */
  now: number;
};

/**
 * One label per work, most important fact first: an upheld fraud verdict, then an open dispute, then a closed
 * window, then a passed audit. "Recorded" means the proof is on-chain but the payment is not settled yet.
 */
export function proofStatus(x: ProofStatusInput): ProofStatus | null {
  if (x.challengeDeadline === null) return null;
  if (x.disputes.some((d) => d.status === "Resolved" && d.verdict === "Fraud")) return "Slashed";
  if (x.disputes.some((d) => d.status !== "Resolved")) return "Disputed";
  if (x.now > x.challengeDeadline) return "Final";
  if (x.auditsPassed > 0 || x.clearedEarly) return "AuditedPass";
  return x.settled ? "InWindow" : "Recorded";
}
