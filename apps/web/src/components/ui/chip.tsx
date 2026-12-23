import type { ProofStatus } from "@infer/protocol";
import type { ReactNode } from "react";
import { brand } from "@/config/brand";
import { formatUnix } from "@/lib/format";
import { cn } from "./cn";

export type Tone = "neutral" | "accent" | "ok" | "danger" | "muted";
const tones: Record<Tone, string> = {
  neutral: "border-line-strong text-fg", accent: "border-accent text-accent", ok: "border-ok text-ok", danger: "border-danger text-danger", muted: "border-line-strong text-muted",
};
export function Chip({ tone = "neutral", children, title, className }: { tone?: Tone; children: ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs whitespace-nowrap", tones[tone], className)}>
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

const proof: Record<ProofStatus, { tone: Tone; label: string }> = {
  Recorded: { tone: "neutral", label: "Recorded" },
  InWindow: { tone: "accent", label: "In challenge window" },
  AuditedPass: { tone: "ok", label: "Audited: pass" },
  Disputed: { tone: "danger", label: "Disputed" },
  Slashed: { tone: "danger", label: "Slashed" },
  Final: { tone: "ok", label: "Final" },
};
export function ProofChip({ status, challengeDeadline }: { status: ProofStatus | null; challengeDeadline?: number | null }) {
  if (!status) return <Chip tone="muted">No proof yet</Chip>;
  const { tone, label } = proof[status];
  return <Chip tone={tone}>{status === "InWindow" && challengeDeadline ? `${label} (ends ${formatUnix(challengeDeadline)})` : label}</Chip>;
}

/** Put next to anything served by a demo miner. */
export function DemoBadge({ label = "Demo miner" }: { label?: string }) {
  return <Chip tone="muted" title="Demo miner: not a real GPU provider">{label}</Chip>;
}
/** On every screen that moves tokens: a link to the audit report, or nothing until one is set in brand.ts. */
export function AuditReport() {
  const url: string | null = brand.audit.reportUrl;
  return url && <a href={url} className="text-xs text-accent underline underline-offset-4">Audit report</a>;
}
/** Verdicts and audits signed by the operator, before an independent verifier set exists. */
export function OperatorBadge() {
  return <Chip tone="muted" title="Decided by the operator's own verifier key, not by an independent verifier set.">Operator-adjudicated</Chip>;
}
