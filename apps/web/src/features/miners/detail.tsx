"use client";
import type { Hex, MinerDetail } from "@infer/protocol";
import { useReadContract } from "wagmi";
import { AddressLink, Copyable, DemoBadge, EmptyState, HashLink, LinkButton, PageHeader, Panel, Stat, Table, Td, Th, TimeAgo, TxLink } from "@/components/ui";
import { formatFlops, formatInt, shortHash } from "@/lib/format";
import { useApi } from "@/lib/api";
import { chain } from "@/lib/chain";
import { minerAccounts } from "@/lib/deployment";
import { DisputeTable, Facts, Load, money, WorkTable } from "@/features/shared/bits";
import { isAddr } from "@/features/shared/chain";
import { auditText, MinerState } from "./list";

export function MinerPage({ address }: { address: string }) {
  const ok = isAddr(address);
  const q = useApi<MinerDetail>(ok ? `/v1/miners/${address}` : null);
  const owner = useReadContract({ ...minerAccounts!, functionName: "ownerOf", args: [address as Hex], chainId: chain.id, query: { enabled: ok && !!minerAccounts, staleTime: Infinity } }).data;
  if (!ok || (q.error?.status === 404 && !q.data))
    return (
      <>
        <PageHeader title="Miner" />
        <Panel flush><EmptyState title="No miner at this address" action={<LinkButton href="/miners" size="sm">See all miners</LinkButton>}>{ok ? "This address has not registered as a miner, or its registration is not indexed yet." : "That is not a full 0x address."}</EmptyState></Panel>
      </>
    );
  return (
    <>
      <PageHeader
        title={`Miner ${shortHash(address)}`}
        badges={q.data && <><MinerState m={q.data} />{q.data.demo && <DemoBadge />}</>}
        description={q.data?.demo ? "This is a demo miner, not a real GPU provider." : undefined}
        actions={q.data?.state === "Active" && q.data.models.length > 0 && <LinkButton href={`/inference?miner=${address}`}>Use this miner</LinkButton>}
      />
      <Load q={q} lines={8}>
        {(m) => (
          <div className="grid gap-6">
            <Panel>
              <div className="grid grid-cols-2 gap-x-6 gap-y-6 lg:grid-cols-4">
                <Stat label="Stake" value={money(m.stake, 0)} hint="Lost in full if fraud is upheld" />
                <Stat label="Verified compute" value={formatFlops(m.verifiedFlops)} hint={`${formatInt(m.settledWork)} ${m.settledWork === 1 ? "session or channel" : "sessions and channels"} settled`} />
                <Stat label="Sampled audits" value={auditText(m.audits)} />
                <Stat label="Work in progress" value={formatInt(m.activeWork)} hint={`${money(m.lockedExposure)} of stake reserved for it`} />
              </div>
            </Panel>
            <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <Panel title="Models" flush>
                {m.models.length ? (
                  <Table caption="Models served" head={<><Th>Model</Th><Th num>Input, per 1M</Th><Th num>Output, per 1M</Th><Th>Weights hash</Th></>}>
                    {m.models.map((x) => <tr key={x.modelHash}><Td>{x.modelId}</Td><Td num>{money(x.priceInPerM)}</Td><Td num>{money(x.priceOutPerM)}</Td><Td><HashLink hash={x.modelHash} label="weights hash" /></Td></tr>)}
                  </Table>
                ) : <EmptyState title="No models listed">This miner cannot take work until it lists a model.</EmptyState>}
              </Panel>
              <Panel title="Registration">
                <Facts rows={[
                  ["Address", <AddressLink key="a" address={m.address} full />], !!owner && !/^0x0+$/.test(owner) && ["Owner wallet", <AddressLink key="o" address={owner} full />], ["Endpoint", <Copyable key="e" value={m.endpoint} label="endpoint" />], ["Tier", m.tier === "HARD" ? "HARD, attested hardware" : "SOFT, no hardware attestation"],
                  ["Declared capacity", `${formatInt(m.capacityGn)} Gn, load ${formatInt(m.load)}`], ["Registered", <TimeAgo key="r" at={m.registeredAt} />],
                  ["Last on-chain heartbeat", <TimeAgo key="h" at={m.lastSeen} />], ["Last reported heartbeat", <TimeAgo key="g" at={m.reportedLastSeen} />],
                  ["Fees held in challenge window", money(m.earnings.held)], ["Fees withdrawn", money(m.earnings.withdrawn)],
                ]} />
              </Panel>
            </div>
            <Panel title="Recent work" flush>{m.recentWork.length ? <WorkTable items={m.recentWork} caption="Recent work" /> : <EmptyState title="No work yet">Sessions and channels with this miner show here once they are opened.</EmptyState>}</Panel>
            <Panel title="Disputes" flush>{m.disputes.length ? <DisputeTable items={m.disputes} caption="Disputes against this miner" /> : <EmptyState title="No disputes">Nobody has challenged this miner&apos;s work.</EmptyState>}</Panel>
            {m.slashes.length > 0 && (
              <Panel title="Stake taken" flush>
                <Table caption="Slashes" head={<><Th>When</Th><Th>Cause</Th><Th num>Amount</Th><Th>Work</Th><Th>Transaction</Th></>}>
                  {m.slashes.map((s) => <tr key={s.txHash + s.workId}><Td><TimeAgo at={s.at} /></Td><Td>{s.liveness ? "Accepted work and did not deliver" : "Fraud upheld"}</Td><Td num>{money(s.amount)}</Td><Td><HashLink hash={s.workId} href={`/sessions/${s.workId}`} copy={false} /></Td><Td><TxLink hash={s.txHash} /></Td></tr>)}
                </Table>
              </Panel>
            )}
          </div>
        )}
      </Load>
    </>
  );
}
