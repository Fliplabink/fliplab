"use client";
import { brand } from "@/config/brand";
import { useMemo, useState } from "react";
import type { MinerSummary } from "@infer/protocol";
import { AddressLink, Chip, DemoBadge, EmptyState, Field, Input, LinkButton, PageHeader, Panel, Select, Table, Td, Th, TimeAgo } from "@/components/ui";
import { env } from "@/lib/env";
import { formatAmount, formatFlops, formatInt } from "@/lib/format";
import { Load, LoadMore, money, TextLink } from "@/features/shared/bits";
import { usePages } from "@/features/shared/chain";

/** The state a buyer cares about, worst first. */
export function MinerState({ m }: { m: Pick<MinerSummary, "state" | "frozen" | "suspended"> }) {
  if (m.state === "Ejected") return <Chip tone="danger">Banned</Chip>;
  if (m.suspended) return <Chip tone="danger" title="A fraud verdict is pending. It cannot take new work.">Suspended</Chip>;
  if (m.frozen) return <Chip tone="danger" title="A dispute is open against this miner. Its stake cannot be withdrawn.">Dispute open</Chip>;
  if (m.state === "Unstaking") return <Chip tone="muted">Leaving</Chip>;
  return <Chip tone="ok">Active</Chip>;
}
export const auditText = (a: MinerSummary["audits"]) => (a.passed + a.failed === 0 ? "None yet" : `${formatInt(a.passed)} of ${formatInt(a.passed + a.failed)} passed`);

type Sort = "stake" | "price" | "flops";
const lowest = (m: MinerSummary) => m.models.reduce<bigint | null>((a, x) => { const p = BigInt(x.priceOutPerM); return a === null || p < a ? p : a; }, null);
const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

export function MinersPage() {
  const q = usePages<MinerSummary>("/v1/miners", { limit: 100 });
  const [text, setText] = useState("");
  const [sort, setSort] = useState<Sort>("stake");
  const [demo, setDemo] = useState(true);
  const rows = useMemo(() => {
    const t = text.trim().toLowerCase();
    const list = (q.data ?? []).filter((m) => (demo || !m.demo) && (!t || m.address.toLowerCase().includes(t) || m.models.some((x) => x.modelId.toLowerCase().includes(t))));
    const price = (m: MinerSummary) => lowest(m) ?? 2n ** 255n;
    return list.sort((a, b) => (sort === "stake" ? cmp(BigInt(b.stake), BigInt(a.stake)) : sort === "flops" ? cmp(BigInt(b.verifiedFlops), BigInt(a.verifiedFlops)) : cmp(price(a), price(b))));
  }, [q.data, text, sort, demo]);
  return (
    <>
      <PageHeader title="Miners" description="Who serves which weights, at what price, and with how much stake behind it. Work is spot-checked, not checked in full." actions={<>{env.points && <LinkButton href="/points" variant="secondary">Mine {brand.token.early}</LinkButton>}<LinkButton href="/miner" variant="secondary">Run a miner</LinkButton></>} />
      <Panel flush>
        <div className="grid items-end gap-4 border-b border-line p-4 sm:grid-cols-[minmax(0,1fr)_14rem_auto] sm:p-5">
          <Field label="Find by model or address"><Input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Model name or 0x…" /></Field>
          <Field label="Sort by"><Select value={sort} onChange={(e) => setSort(e.target.value as Sort)}><option value="stake">Most stake</option><option value="price">Lowest output price</option><option value="flops">Most verified compute</option></Select></Field>
          <label className="flex min-h-11 items-center gap-3 text-sm"><input type="checkbox" className="size-4 accent-accent" checked={demo} onChange={(e) => setDemo(e.target.checked)} />Show demo miners</label>
        </div>
        <Load q={q} lines={6} title="The miner list could not be loaded">
          {(all) =>
            !all.length ? (
              <EmptyState title="No miner has registered yet" action={<LinkButton href="/miner" size="sm">Register a miner</LinkButton>}>Registered miners appear here with their models and prices as soon as their transaction is indexed.</EmptyState>
            ) : !rows.length ? (
              <EmptyState title="No miner matches">Clear the search box{demo ? "" : " or show demo miners"} to see all of them.</EmptyState>
            ) : (
              <Table stack caption="Miners" head={<><Th>Miner</Th><Th>State</Th><Th>Models, price per 1M tokens in / out</Th><Th>Tier</Th><Th num>Stake</Th><Th num>Verified compute</Th><Th>Sampled audits</Th><Th>Last seen (reported)</Th></>}>
                {rows.map((m) => (
                  <tr key={m.address} role="row">
                    <Td role="cell"><span className="inline-flex flex-col items-start gap-1.5"><AddressLink address={m.address} internal={`/miners/${m.address}`} />{m.demo && <DemoBadge />}</span></Td>
                    <Td role="cell" className="max-sm:justify-self-end"><MinerState m={m} /></Td>
                    <Td role="cell" label="Models, price per 1M tokens in / out" className="max-sm:col-span-2">
                      {m.models.length ? <ul className="grid gap-1">{m.models.map((x) => <li key={x.modelHash} className="flex gap-4 max-sm:justify-between"><span className="sm:whitespace-nowrap">{x.modelId}</span><span className="tnum whitespace-nowrap text-muted">{formatAmount(x.priceInPerM)} / {money(x.priceOutPerM)}</span></li>)}</ul> : <span className="text-muted">None listed</span>}
                    </Td>
                    <Td role="cell" label="Tier">{m.tier}</Td>
                    <Td role="cell" label="Stake" num>{money(m.stake, 0)}</Td>
                    <Td role="cell" label="Verified compute" num>{formatFlops(m.verifiedFlops)}</Td>
                    <Td role="cell" label="Sampled audits">{auditText(m.audits)}</Td>
                    <Td role="cell" label="Last seen (reported)"><TimeAgo at={Math.max(m.lastSeen ?? 0, m.reportedLastSeen ?? 0) || null} /></Td>
                  </tr>
                ))}
              </Table>
            )
          }
        </Load>
        <LoadMore q={q} />
      </Panel>
      <p className="mt-4 text-xs text-muted">Last seen comes from the miner&apos;s own heartbeats. Audits are samples, so a clean record is not proof that every answer was right. <TextLink href="/docs/verification">How checks work</TextLink></p>
    </>
  );
}
