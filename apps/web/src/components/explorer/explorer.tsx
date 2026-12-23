"use client";
import type { AuditItem, Page, ProtocolEvent, RewardsOverview, SlashItem, WorkSummary } from "@infer/protocol";
import { useInfiniteQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { WorkTable } from "@/components/overview/overview";
import { AddressLink, Button, Chip, Countdown, EmptyState, ErrorState, HashLink, Input, OperatorBadge, Panel, Skeleton, Table, Tabs, Td, Th, TimeAgo, TxLink } from "@/components/ui";
import { brand } from "@/config/brand";
import { ApiError, apiGet, useApi } from "@/lib/api";
import { formatAmount, formatInt, shortHash } from "@/lib/format";

/** Cursor-paged list from the read API with loading, error, empty and "older" states. */
function Paged<T>({ path, empty, children }: { path: string; empty: ReactNode; children: (items: T[]) => ReactNode }) {
  const q = useInfiniteQuery<Page<T>, ApiError>({
    queryKey: ["api", "paged", path],
    queryFn: ({ pageParam, signal }) => apiGet<Page<T>>(`${path}?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam as string)}` : ""}`, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    refetchInterval: 15_000,
  });
  if (q.isPending) return <Skeleton lines={6} />;
  if (q.error && !q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const items = q.data.pages.flatMap((p) => p.items);
  if (!items.length) return <EmptyState title="Nothing recorded yet">{empty}</EmptyState>;
  return (
    <>
      {children(items)}
      {q.hasNextPage && <div className="border-t border-line p-4"><Button variant="secondary" size="sm" busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Load older</Button></div>}
    </>
  );
}

const spaced = (name: string) => name.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/^./, (c) => c.toUpperCase());
const amountKeys = /amount|share|stake|fee|deposit|refund|bond|paid|slashed|bounty|total|budget|price/i;
function Arg({ name, value }: { name: string; value: string | boolean }) {
  const v = String(value);
  return (
    <div className="flex flex-wrap gap-x-3">
      <dt className="text-muted">{name}</dt>
      <dd className="min-w-0 break-all">{/^0x[0-9a-fA-F]{40}$/.test(v) ? <AddressLink address={v} full /> : /^0x/.test(v) && v.length > 20 ? <HashLink hash={v} full /> : /^\d{12,}$/.test(v) && amountKeys.test(name) ? formatAmount(v) : v}</dd>
    </div>
  );
}
function EventRow({ e }: { e: ProtocolEvent }) {
  const [open, setOpen] = useState(false);
  const args = Object.entries(e.args);
  return (
    <>
      <tr>
        <Td><button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-left underline decoration-line-strong underline-offset-4 hover:text-accent">{spaced(e.name)}</button></Td>
        <Td className="text-muted">{e.contract}</Td>
        <Td>{e.workId ? <Link href={`/sessions/${e.workId}`} className="underline decoration-line-strong underline-offset-4 hover:text-accent">{shortHash(e.workId)}</Link> : "—"}</Td>
        <Td num>{formatInt(e.blockNumber)}</Td>
        <Td><TxLink hash={e.txHash} /></Td>
        <Td num><TimeAgo at={e.at} /></Td>
      </tr>
      {open && <tr><Td colSpan={6} className="whitespace-normal"><dl className="grid gap-1.5 text-xs">{args.length ? args.map(([k, v]) => <Arg key={k} name={k} value={v} />) : "This event carries no fields."}</dl></Td></tr>}
    </>
  );
}

const Events = () => (
  <Paged<ProtocolEvent> path="/v1/events" empty="Protocol events show up here as soon as the first contract call is indexed.">
    {(items) => <Table caption="Protocol events, newest first" head={<><Th>Event</Th><Th>Contract</Th><Th>Work</Th><Th num>Block</Th><Th>Transaction</Th><Th num>When</Th></>}>{items.map((e) => <EventRow key={e.id} e={e} />)}</Table>}
  </Paged>
);
const Audits = () => (
  <Paged<AuditItem> path="/v1/audits" empty="Sampled audits are listed here with their result and reason.">
    {(items) => (
      <Table caption="Audit reports, newest first" head={<><Th>Result</Th><Th>Work</Th><Th num>Turn</Th><Th>Reason</Th><Th>Signed by</Th><Th>Transaction</Th><Th num>When</Th></>}>
        {items.map((a) => (
          <tr key={`${a.txHash}-${a.workId}-${a.turnIndex}`}>
            <Td><Chip tone={a.pass ? "ok" : "danger"}>{a.pass ? "Pass" : "Fail"}</Chip></Td>
            <Td><Link href={`/sessions/${a.workId}`} className="underline underline-offset-4">{shortHash(a.workId)}</Link></Td>
            <Td num>{a.turnIndex}</Td>
            <Td className="min-w-64 whitespace-normal">{a.reason}</Td>
            <Td>{a.operatorAdjudicated ? <OperatorBadge /> : "Verifier quorum"}</Td>
            <Td><TxLink hash={a.txHash} /></Td>
            <Td num><TimeAgo at={a.at} /></Td>
          </tr>
        ))}
      </Table>
    )}
  </Paged>
);
const Slashes = () => (
  <Paged<SlashItem> path="/v1/slashes" empty="No miner has lost stake. Fraud verdicts and missed deliveries are listed here.">
    {(items) => (
      <Table caption="Stake taken from miners, newest first" head={<><Th>Miner</Th><Th>Cause</Th><Th num>{brand.token.ticker} taken</Th><Th>Work</Th><Th>Transaction</Th><Th num>When</Th></>}>
        {items.map((s) => (
          <tr key={`${s.txHash}-${s.workId}`}>
            <Td><AddressLink address={s.miner} internal={`/miners/${s.miner}`} /></Td>
            <Td>{s.liveness ? "Missed delivery" : "Fraud"}</Td>
            <Td num>{formatAmount(s.amount)}</Td>
            <Td><Link href={`/sessions/${s.workId}`} className="underline underline-offset-4">{shortHash(s.workId)}</Link></Td>
            <Td><TxLink hash={s.txHash} /></Td>
            <Td num><TimeAgo at={s.at} /></Td>
          </tr>
        ))}
      </Table>
    )}
  </Paged>
);
const Work = ({ path, what }: { path: string; what: string }) => (
  <Paged<WorkSummary> path={path} empty={<>No {what} yet. <Link href="/inference" className="text-accent underline underline-offset-4">Run a model</Link> to make the first one.</>}>
    {(items) => <WorkTable caption={`All ${what}, newest first`} items={items} />}
  </Paged>
);
function Rewards() {
  const { data, error, refetch, isPending } = useApi<RewardsOverview>("/v1/rewards");
  if (isPending) return <Skeleton lines={6} />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!data.epochs.length) return <EmptyState title={data.funded ? "No reward epoch has been posted yet" : "Reward reserve not funded"}>{data.funded ? "The first list appears after the first full epoch." : "Nothing is paid until someone funds the reserve."}</EmptyState>;
  return (
    <Table caption="Reward epochs" head={<><Th num>Epoch</Th><Th>Root</Th><Th num>Total</Th><Th num>Claimed</Th><Th>State</Th><Th num>Posted</Th></>}>
      {data.epochs.map((e) => (
        <tr key={e.epoch}>
          <Td num>{e.epoch}</Td>
          <Td><HashLink hash={e.root} /></Td>
          <Td num>{formatAmount(e.total)}</Td>
          <Td num>{formatAmount(e.claimedTotal)}</Td>
          <Td className="whitespace-normal">{e.cancelled ? <span className="text-danger">Cancelled{e.cancelReason && `: ${e.cancelReason}`}</span> : <Countdown to={e.claimableAt} prefix="Claims open in " done="Claims open" />}</Td>
          <Td num><TimeAgo at={e.postedAt} /></Td>
        </tr>
      ))}
    </Table>
  );
}

function Search() {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [error, setError] = useState("");
  const go = (e: FormEvent) => {
    e.preventDefault();
    const v = q.trim();
    if (/^0x[0-9a-fA-F]{64}$/.test(v)) router.push(`/sessions/${v.toLowerCase()}`);
    else if (/^0x[0-9a-fA-F]{40}$/.test(v)) router.push(`/miners/${v}`);
    else setError("Paste a session or channel id (66 characters) or a miner address (42 characters).");
  };
  return (
    <form role="search" onSubmit={go} className="grid gap-2">
      <div className="flex gap-2">
        <Input aria-label="Session id, channel id or miner address" aria-invalid={!!error || undefined} aria-describedby={error ? "search-error" : undefined} placeholder="Session id, channel id or miner address" value={q} onChange={(e) => { setQ(e.target.value); setError(""); }} />
        <Button type="submit" variant="secondary">Find</Button>
      </div>
      {error && <p id="search-error" role="alert" className="text-sm text-danger">{error}</p>}
    </form>
  );
}

export function Explorer() {
  const wrap = (node: ReactNode) => <Panel flush>{node}</Panel>;
  return (
    <div className="grid gap-6">
      <Search />
      <Tabs
        label="What to list"
        items={[
          { id: "events", label: "All events", content: wrap(<Events />) },
          { id: "sessions", label: "Sessions", content: wrap(<Work path="/v1/sessions" what="sessions" />) },
          { id: "channels", label: "Channels", content: wrap(<Work path="/v1/channels" what="channels" />) },
          { id: "audits", label: "Audits", content: wrap(<Audits />) },
          { id: "slashes", label: "Slashes", content: wrap(<Slashes />) },
          { id: "rewards", label: "Rewards", content: wrap(<Rewards />) },
        ]}
      />
    </div>
  );
}
