"use client";
import Link from "next/link";
import type { ReactNode } from "react";
import type { DisputeSummary, ProtocolEvent, WorkSummary } from "@infer/protocol";
import { AddressLink, Button, Chip, DemoBadge, ErrorState, Field, HashLink, Input, ProofChip, Skeleton, Table, Td, Th, TimeAgo, TxLink, type Tone } from "@/components/ui";
import { brand } from "@/config/brand";
import { formatAmount, formatDuration, formatUnix, parseAmount, shortHash } from "@/lib/format";
import { useChainNow } from "./chain";

export const ticker = brand.token.ticker;
export const money = (v: bigint | string | null | undefined, maxFraction = 4) => formatAmount(v, { symbol: ticker, maxFraction });

type QueryLike<T> = { data: T | undefined; error: unknown; isError: boolean; refetch: () => unknown };
/** Loading, failure and data in one place. Old data stays on screen, with a note, when a refresh fails. */
export function Load<T>({ q, children, lines, title }: { q: QueryLike<T>; children: (data: T) => ReactNode; lines?: number; title?: string }) {
  if (q.data !== undefined)
    return (
      <>
        {q.isError && <p role="status" className="px-4 py-2 text-xs text-danger">The last refresh failed. This is the data from before it.</p>}
        {children(q.data)}
      </>
    );
  if (q.isError) return <ErrorState error={q.error} title={title} onRetry={() => void q.refetch()} />;
  return <Skeleton lines={lines ?? 4} />;
}

export function LoadMore({ q }: { q: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => unknown } }) {
  if (!q.hasNextPage) return null;
  return <div className="border-t border-line p-3"><Button size="sm" variant="secondary" busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Load more</Button></div>;
}

/** Name and value rows. Values wrap; names sit above them on narrow screens. */
export function Facts({ rows }: { rows: ([ReactNode, ReactNode] | null | false)[] }) {
  return (
    <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-[minmax(9rem,auto)_minmax(0,1fr)]">
      {rows.filter((r): r is [ReactNode, ReactNode] => !!r).map(([k, v], i) => (
        <div key={i} className="grid gap-0.5 sm:contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words tnum">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export type Step = { name: string; when?: string; body: ReactNode };
/** What happens, in order. `when` is a deadline or a length of time. */
export function Steps({ items }: { items: Step[] }) {
  return (
    <ol className="text-sm">
      {items.map((s, i) => (
        <li key={s.name} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-line py-4 first:border-0 first:pt-0 last:pb-0 sm:grid-cols-[1.25rem_12rem_minmax(0,1fr)] sm:gap-x-5">
          <span aria-hidden className="text-accent tnum">{i + 1}</span>
          <div><h3 className="font-bold">{s.name}</h3>{s.when && <p className="text-xs text-accent">{s.when}</p>}</div>
          <p className="max-w-prose text-muted max-sm:col-start-2">{s.body}</p>
        </li>
      ))}
    </ol>
  );
}

/** Time left by the chain's clock. `done` shows once it has passed. */
export function TimeLeft({ to, done = "passed" }: { to: number | null | undefined; done?: ReactNode }) {
  const now = useChainNow();
  if (!to) return <>—</>;
  return <time dateTime={new Date(to * 1000).toISOString()} title={formatUnix(to)} className="tnum">{now === null ? formatUnix(to) : now >= to ? done : formatDuration(to - now)}</time>;
}

export function TextLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} className="underline decoration-line-strong underline-offset-4 hover:text-accent">{children}</Link>;
}

/** Amount input in whole tokens, with the balance and a button that fills it in. */
export function AmountField({ label, value, onChange, max, maxLabel = "Balance", hint, decimals = 18, symbol = ticker, optional }: {
  label: ReactNode; value: string; onChange: (v: string) => void; max?: bigint; maxLabel?: string; hint?: ReactNode; decimals?: number; symbol?: string; optional?: boolean;
}) {
  const parsed = parseAmount(value, decimals);
  const error = value === "" ? undefined : parsed === null ? `Enter a number with up to ${decimals} decimals.` : max !== undefined && parsed > max ? `That is more than your ${maxLabel.toLowerCase()}.` : undefined;
  return (
    <div className="grid content-start gap-1.5">
      <Field label={<>{label} <span className="text-muted">({symbol}{optional ? ", optional" : ""})</span></>} hint={hint} error={error}>
        <Input inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder="0" />
      </Field>
      {max !== undefined && (
        <p className="flex items-baseline justify-between gap-3 text-xs text-muted">
          <span className="tnum">{maxLabel} {formatAmount(max, { decimals })}</span>
          <button type="button" className="min-h-6 px-1 text-fg underline decoration-line-strong underline-offset-4 hover:text-accent" onClick={() => onChange(formatAmount(max, { decimals, maxFraction: decimals }).replace(/,/g, ""))}>
            Use all<span className="sr-only"> of {maxLabel.toLowerCase()} for {label}</span>
          </button>
        </p>
      )}
    </div>
  );
}

const workTone: Record<WorkSummary["status"], Tone> = {
  Requested: "accent", Accepted: "accent", Submitted: "accent", Settled: "ok", Refunded: "muted", Cancelled: "muted", Open: "accent", Closing: "neutral",
};
export const WorkStatus = ({ status }: { status: WorkSummary["status"] }) => <Chip tone={workTone[status]}>{status}</Chip>;

export function WorkTable({ items, caption }: { items: WorkSummary[]; caption: string }) {
  return (
    <Table caption={caption} head={<><Th>Work</Th><Th>Model</Th><Th>Status</Th><Th>Proof</Th><Th num>Amount</Th><Th>Opened</Th></>}>
      {items.map((w) => (
        <tr key={w.id}>
          <Td><span className="mr-2 text-muted">{w.kind === "channel" ? "Channel" : "Session"}</span><HashLink hash={w.id} href={`/sessions/${w.id}`} copy={false} /></Td>
          <Td><span className="mr-2">{w.modelId ?? shortHash(w.modelHash)}</span>{w.demo && <DemoBadge />}</Td>
          <Td><WorkStatus status={w.status} /></Td>
          <Td><ProofChip status={w.proofStatus} challengeDeadline={w.challengeDeadline} /></Td>
          <Td num>{money(w.amount)}</Td>
          <Td><TimeAgo at={w.createdAt} /></Td>
        </tr>
      ))}
    </Table>
  );
}

export const claimText: Record<DisputeSummary["claim"], string> = {
  WrongModel: "Wrong model", BadFingerprint: "Bad fingerprint", BadTranscript: "Bad transcript", EvidenceUnavailable: "Evidence not served", FailedAudit: "Failed audit",
};
export const disputeStatusText: Record<DisputeSummary["status"], string> = {
  AwaitingResponse: "Waiting for the miner", Bisecting: "Narrowing to one turn", AwaitingVerdict: "Waiting for a verdict", VerdictPending: "Verdict posted, appeal open", Resolved: "Resolved",
};
export function VerdictChip({ d }: { d: Pick<DisputeSummary, "verdict" | "status"> }) {
  if (d.verdict === "None") return <Chip tone="muted">No verdict yet</Chip>;
  return <Chip tone={d.verdict === "Fraud" ? "danger" : "ok"}>{d.verdict === "Fraud" ? "Fraud upheld" : "Frivolous"}{d.status === "VerdictPending" ? ", pending" : ""}</Chip>;
}
export function DisputeTable({ items, caption }: { items: DisputeSummary[]; caption: string }) {
  return (
    <Table caption={caption} head={<><Th>Dispute</Th><Th>Claim</Th><Th>Status</Th><Th>Verdict</Th><Th>Next deadline</Th><Th num>Bond</Th><Th>Miner</Th></>}>
      {items.map((d) => (
        <tr key={d.id}>
          <Td><HashLink hash={d.id} href={`/disputes/${d.id}`} copy={false} /></Td>
          <Td>{claimText[d.claim]}, turn {d.turnIndex}</Td>
          <Td>{disputeStatusText[d.status]}</Td>
          <Td><VerdictChip d={d} /></Td>
          <Td>{d.status === "Resolved" ? "—" : <TimeLeft to={d.executableAt ?? d.deadline} />}</Td>
          <Td num>{money(d.bond)}</Td>
          <Td><AddressLink address={d.miner} internal={`/miners/${d.miner}`} copy={false} /></Td>
        </tr>
      ))}
    </Table>
  );
}

const spaced = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^(.)(.*)$/, (_, a: string, b: string) => a + b.toLowerCase());
const eventText: Record<string, string> = {
  SessionRequested: "Session requested and fee escrowed", SessionAccepted: "Miner accepted", SessionSubmitted: "Result submitted", SessionConfirmed: "Buyer confirmed",
  SessionSettled: "Payment settled", SessionTimedOut: "Timed out, fee refunded", SessionCancelled: "Cancelled by the buyer",
  ChannelOpened: "Channel opened", ChannelToppedUp: "Deposit increased", ChannelClosing: "Close started", ChannelStateUpdated: "Newer signed state posted",
  ChannelSettled: "Channel settled", ChannelRefunded: "Deposit refunded", ProofRecorded: "Transcript root and fingerprint commitment recorded",
  EvidenceCommitted: "Evidence hash committed", EvidenceAttested: "A verifier confirmed the evidence can be downloaded", EvidenceRequested: "Evidence requested for a dispute",
  EvidenceUnavailable: "Evidence was not served in time", PaymentSplit: "Fee split", EarningsWithdrawn: "Miner withdrew its share", EarningsFrozen: "Miner share freeze changed",
  EarningsCleared: "Miner share released early after verifier clearance", EarningsRefunded: "Buyer refunded", AuditReported: "Sampled audit reported",
  DisputeOpened: "Dispute opened", DisputeResponded: "Miner responded", BisectionStarted: "Bisection started", BisectionMove: "Midpoint commitment posted",
  BisectionNarrowed: "Range narrowed", VerdictPosted: "Verdict posted", VerdictOverturned: "Verdict overturned on appeal", DisputeResolved: "Dispute resolved",
  MinerSlashed: "Miner stake slashed", MinerEjected: "Miner banned", MinerFrozen: "Miner stake freeze changed", DelegateSpent: "Paid from a spend vault",
};
export function Timeline({ events }: { events: ProtocolEvent[] }) {
  if (!events.length) return <p className="text-sm text-muted">No events indexed yet. They appear a few seconds after the transaction.</p>;
  return (
    <ol className="relative ml-1 grid gap-5 border-l border-line-strong pl-5">
      {events.map((e) => (
        <li key={e.id} className="relative text-sm">
          <span aria-hidden className="absolute top-1.5 -left-[1.55rem] size-2 bg-accent" />
          <p>{eventText[e.name] ?? spaced(e.name)}</p>
          {typeof e.args.reason === "string" && e.args.reason && <p className="mt-1 text-muted">Reason: {e.args.reason}</p>}
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-muted"><span className="tnum">{formatUnix(e.at)}</span><span>block {e.blockNumber}</span><TxLink hash={e.txHash} copy={false} /></p>
        </li>
      ))}
    </ol>
  );
}
