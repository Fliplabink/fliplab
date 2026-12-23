"use client";
import type { AccountView, NetworkStats, StakeView, WorkSummary } from "@infer/protocol";
import Link from "next/link";
import { AddressLink, Chip, DemoBadge, EmptyState, ErrorState, LinkButton, Panel, ProofChip, Skeleton, Stat, Table, Td, Th, TimeAgo } from "@/components/ui";
import { brand } from "@/config/brand";
import { useApi } from "@/lib/api";
import { coin, isOwnChain } from "@/lib/chain";
import { formatAmount, formatFlops, formatInt, formatUnix, shortHash } from "@/lib/format";
import { ConnectButton, useWallet } from "@/lib/wallet";

export function WorkTable({ items, caption }: { items: WorkSummary[]; caption: string }) {
  return (
    <Table caption={caption} head={<><Th>Work</Th><Th>Model</Th><Th>Miner</Th><Th>Status</Th><Th>Proof</Th><Th num>{brand.token.ticker}</Th><Th num>Opened</Th></>}>
      {items.map((w) => (
        <tr key={w.id}>
          <Td><Link href={`/sessions/${w.id}`} className="underline decoration-line-strong underline-offset-4 hover:text-accent">{w.kind === "channel" ? "Channel" : "Session"} {shortHash(w.id)}</Link></Td>
          <Td>{w.modelId ?? shortHash(w.modelHash)}</Td>
          <Td><span className="flex items-center gap-2">{w.miner ? <AddressLink address={w.miner} internal={`/miners/${w.miner}`} copy={false} /> : "Not matched"}{w.demo && <DemoBadge />}</span></Td>
          <Td>{w.status}</Td>
          <Td>{w.proofStatus ? <ProofChip status={w.proofStatus} challengeDeadline={w.challengeDeadline} /> : "—"}</Td>
          <Td num>{formatAmount(w.amount)}</Td>
          <Td num><TimeAgo at={w.createdAt} /></Td>
        </tr>
      ))}
    </Table>
  );
}

function Account() {
  const w = useWallet();
  const account = useApi<AccountView>(w.address ? `/v1/accounts/${w.address}` : null);
  const stake = useApi<StakeView>(w.address ? `/v1/stakes/${w.address}` : null);
  if (!w.isConnected || !w.address)
    return (
      <Panel>
        <EmptyState title="Connect a wallet to see your balance and work" action={<ConnectButton />}>Network activity below is public and needs no wallet.</EmptyState>
      </Panel>
    );
  const stat = "border-line p-4 sm:p-5";
  return (
    <>
      <Panel flush title="Your wallet" actions={<AddressLink address={w.address} />}>
        <div className="grid grid-cols-2 lg:grid-cols-4">
          <Stat className={stat} label={`${brand.token.ticker} balance`} value={formatAmount(w.fullBalance)} />
          {!isOwnChain && <Stat className={stat} label={`${coin} for network costs`} value={formatAmount(w.coinBalance, { maxFraction: 5 })} />}
          <Stat className={stat} label="Staked" value={formatAmount(stake.data?.staked)} />
          <Stat className={stat} label="Open channels" value={formatInt(account.data?.openChannels.length)} />
        </div>
      </Panel>
      {account.data && account.data.openChannels.length > 0 && <Panel flush title="Open channels"><WorkTable caption="Your open channels" items={account.data.openChannels} /></Panel>}
      <Panel flush title="Your recent work">
        {account.isLoading ? <Skeleton /> : account.error ? <ErrorState error={account.error} onRetry={() => void account.refetch()} /> : account.data?.work.length ? (
          <WorkTable caption="Your recent sessions and channels" items={account.data.work} />
        ) : (
          <EmptyState title="No sessions yet" action={<LinkButton href="/inference">Run a model</LinkButton>}>Pick a model, open a channel with a miner, and the session shows up here with its proof status.</EmptyState>
        )}
      </Panel>
    </>
  );
}

export function NetworkPanel() {
  const { data: s, error, refetch, isLoading } = useApi<NetworkStats>("/v1/stats");
  const stat = "p-4 sm:p-5";
  return (
    <Panel flush title="Network" actions={s && <span className="text-xs text-muted">Indexed to block {formatInt(s.indexedBlock)}, {formatUnix(s.indexedAt)}</span>}>
      {isLoading ? <Skeleton /> : error || !s ? <ErrorState error={error} onRetry={() => void refetch()} /> : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4">
            <Stat className={stat} label="Active miners" value={formatInt(s.minersActive)} hint={s.minersDemo ? `${formatInt(s.minersDemo)} of them demo miners` : undefined} />
            <Stat className={stat} label="Models served" value={formatInt(s.modelsServed)} />
            <Stat className={stat} label="Settled work" value={formatInt(s.sessionsSettled + s.channelsSettled)} hint={`${formatInt(s.sessionsSettled)} sessions, ${formatInt(s.channelsSettled)} channels`} />
            <Stat className={stat} label="Paid to miners" value={formatAmount(s.paidToMiners, { maxFraction: 2 })} hint={brand.token.ticker} />
            <Stat className={stat} label="Recorded compute" value={formatFlops(s.verifiedFlops)} hint="Estimated from token counts" />
            <Stat className={stat} label="Audits passed" value={formatInt(s.auditsPassed)} hint={`${formatInt(s.auditsFailed)} failed`} />
            <Stat className={stat} label="Open disputes" value={formatInt(s.disputesOpen)} />
            <Stat className={stat} label="Miners slashed" value={formatInt(s.minersSlashed)} />
          </div>
          {s.operatorAdjudicated && <p className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-3 text-xs text-muted sm:px-5"><Chip tone="muted">Operator-adjudicated</Chip>Audits and verdicts are signed by the operator until three independent verifiers are active.</p>}
        </>
      )}
    </Panel>
  );
}

export function Overview() {
  return <div className="grid gap-6"><Account /><NetworkPanel /></div>;
}
