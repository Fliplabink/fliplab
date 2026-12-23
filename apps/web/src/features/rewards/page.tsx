"use client";
import { homeChain, isOwnChain } from "@/lib/chain";
import { useState } from "react";
import { params } from "@infer/config";
import type { ClaimItem, EpochDetail, Page, RewardsOverview } from "@infer/protocol";
import { AddressLink, Button, Chip, EmptyState, HashLink, Modal, PageHeader, Panel, Stat, Table, Td, Th, AuditReport } from "@/components/ui";
import { useApi } from "@/lib/api";
import { formatBps, formatInt, formatUnix, parseAmount } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { AmountField, Load, money, TextLink, TimeLeft } from "@/features/shared/bits";
import { useChainNow, useRead } from "@/features/shared/chain";

function Claims() {
  const { address } = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const q = useApi<Page<ClaimItem>>(`/v1/rewards/claims/${address}`);
  return (
    <>
      <Load q={q}>
        {({ items }) => items.length ? (
          <Table caption="Your epoch rewards" head={<><Th>Epoch</Th><Th num>Amount</Th><Th>Claims open</Th><Th><span className="sr-only">Action</span></Th></>}>
            {items.map((c) => {
              const open = now !== null && now >= c.claimableAt;
              return (
                <tr key={c.epoch}>
                  <Td>{c.epoch}</Td><Td num>{money(c.amount)}</Td><Td>{open ? formatUnix(c.claimableAt) : <>in <TimeLeft to={c.claimableAt} done="moments" /></>}</Td>
                  <Td className="text-right">{c.claimed ? <Chip tone="ok">Claimed</Chip> : <Button size="sm" disabled={!open} busy={tx.busy} aria-label={`Claim epoch ${c.epoch}`} onClick={() => void tx.run({ label: `Claim epoch ${c.epoch}`, contract: "RewardReserve", functionName: "claim", args: [BigInt(c.epoch), c.account, BigInt(c.amount), c.proof] })}>Claim</Button>}</Td>
                </tr>
              );
            })}
          </Table>
        ) : <EmptyState title="Nothing to claim">Miners, verifiers and buyers appear in an epoch after their work was settled and verified in it, and only while the reserve is funded. Staking rewards are claimed on the <TextLink href="/stake">stake page</TextLink>.</EmptyState>}
      </Load>
      {tx.state.phase !== "idle" && <div className="p-4"><TxStatus tx={tx} /></div>}
    </>
  );
}

function Fund() {
  const w = useWallet();
  const tx = useTx();
  const [amount, setAmount] = useState("");
  const [open, setOpen] = useState(false);
  const v = parseAmount(amount);
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => { tx.reset(); setOpen(true); }}>Fund the reserve</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Fund the reserve">
        <RequireWallet>
          <form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); if (v && (await tx.run({ label: "Fund reserve", contract: "RewardReserve", functionName: "fund", args: [v], approve: { spender: "RewardReserve", amount: v } }))) setAmount(""); }}>
            <p className="border border-danger p-4 text-sm">This is a one-way transfer. You cannot get it back, and it gives you no claim on rewards.</p>
            <AmountField label="Amount to give" value={amount} onChange={setAmount} max={w.tokenBalance} />
            <div><Button type="submit" busy={tx.busy} disabled={!v || (w.tokenBalance !== undefined && v > w.tokenBalance)}>Send to the reserve</Button></div>
            <TxStatus tx={tx} />
          </form>
        </RequireWallet>
      </Modal>
    </>
  );
}

function EpochModal({ epoch, onClose }: { epoch: number | null; onClose: () => void }) {
  const q = useApi<EpochDetail>(epoch === null ? null : `/v1/rewards/${epoch}`, { refetchInterval: false });
  return (
    <Modal open={epoch !== null} onClose={onClose} title={`Epoch ${epoch ?? ""}`}>
      <Load q={q}>
        {(e) => (
          <div className="grid gap-5 text-sm">
            {e.cancelled && <p className="border border-danger p-3">Cancelled by the governor. Reason: {e.cancelReason ?? "none recorded"}</p>}
            <p className="break-all text-muted">Allocation file: {e.uri || "none"}</p>
            {e.allocations.length ? (
              <Table caption="Allocations" maxHeight="18rem" head={<><Th>Account</Th><Th num>Miner</Th><Th num>Verifier</Th><Th num>Agent</Th><Th num>Total</Th></>}>
                {e.allocations.map((a) => <tr key={a.account}><Td><AddressLink address={a.account} copy={false} /></Td><Td num>{money(a.roles.miner, 2)}</Td><Td num>{money(a.roles.verifier, 2)}</Td><Td num>{money(a.roles.agent, 2)}</Td><Td num>{money(a.amount, 2)}</Td></tr>)}
              </Table>
            ) : <p>No allocations are published for this epoch.</p>}
            {e.excluded.length > 0 && (
              <div><h3 className="mb-2 font-bold">Work left out</h3><ul className="grid gap-2">{e.excluded.map((x) => <li key={x.workId}><HashLink hash={x.workId} href={`/sessions/${x.workId}`} copy={false} /> <span className="text-muted">{x.reason}</span></li>)}</ul></div>
            )}
          </div>
        )}
      </Load>
    </Modal>
  );
}

/** Era rates as fractions of the first era, drawn to scale. */
function Schedule({ era }: { era: number | undefined }) {
  const steps = Array.from({ length: params.reward.eraHalvings + 1 }, (_, i) => i);
  return (
    <ol className="grid gap-2 text-sm">
      {steps.map((i) => (
        <li key={i} className="grid grid-cols-[5.5rem_minmax(0,1fr)_3.5rem] items-center gap-3">
          <span className={i === Math.min(era ?? -1, params.reward.eraHalvings) ? "font-bold" : "text-muted"}>Era {i}{i === params.reward.eraHalvings ? " on" : ""}</span>
          <span aria-hidden className="block h-3 bg-raised"><span className={`block h-3 ${i === Math.min(era ?? -1, params.reward.eraHalvings) ? "bg-accent" : "bg-line-strong"}`} style={{ width: `${100 / 2 ** i}%` }} /></span>
          <span className="text-right tnum">{i === 0 ? "1" : `1/${2 ** i}`}</span>
        </li>
      ))}
    </ol>
  );
}

export function RewardsPage() {
  const q = useApi<RewardsOverview>("/v1/rewards");
  const chainReserve = useRead<bigint>("RewardReserve", "reserveBalance");
  const rate = useRead<bigint>("RewardReserve", "currentDailyRelease");
  const era = useRead<bigint>("RewardReserve", "currentEra");
  const released = useRead<bigint>("RewardReserve", "totalReleased");
  const [epoch, setEpoch] = useState<number | null>(null);
  const reserve = chainReserve.data ?? (q.data ? BigInt(q.data.reserveBalance) : undefined);
  const eraNow = era.data !== undefined ? Number(era.data) : q.data?.currentEra;
  const daily = rate.data ?? q.data?.currentDailyRelease;
  const total = released.data ?? q.data?.totalReleased;
  const s = params.reward.splitBps;
  return (
    <>
      <PageHeader title="Rewards" badges={<AuditReport />} description={isOwnChain ? "Every block creates new coins. Nine tenths go to this reserve, which pays for settled work, on a schedule that shrinks." : `Miners are paid by their customers for now. Daily rewards start on ${homeChain.name}, where new coins are created. On this page nothing is minted.`} actions={<Fund />} />
      <div className="grid gap-6">
        {reserve === 0n && <div role="status" className="border border-danger p-4 text-sm"><p className="font-bold">Reward reserve not funded</p><p className="mt-1 text-muted">The schedule below has nothing to pay from. No rewards are released until tokens are sent to the reserve.{!isOwnChain && ` The project does not plan to fund it here: rewards start on ${homeChain.name}.`}</p></div>}
        <Panel>
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="In the reserve" value={reserve === undefined ? null : reserve === 0n ? "Not funded" : money(reserve, 2)} />
            <Stat label="Current era" value={eraNow ?? null} hint="Each era is 730 days" />
            <Stat label="Scheduled per day" value={daily === undefined ? null : money(daily, 2)} hint="A ceiling. It is capped by what is in the reserve" />
            <Stat label="Released so far" value={total === undefined ? null : money(total, 2)} />
          </div>
        </Panel>
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <Panel title="Release rate by era"><Schedule era={eraNow} /><p className="mt-4 text-xs text-muted">Each era releases half as much per day as the one before, down to 1/{2 ** params.reward.eraHalvings}, then stays there.</p></Panel>
          <Panel title="Who shares each release">
            <Table caption="Reward split" head={<><Th>Role</Th><Th num>Part</Th><Th>Weighted by</Th></>}>
              {([["Miners", s.miners, "Verified compute delivered"], ["Verifiers", s.verifiers, "Equal per active seat"], ["Buyers and brokers", s.agents, "Settled, verified spend"], ["Stakers", s.stakers, "Stake in the pool"]] as const).map(([role, bps, by]) => <tr key={role}><Td>{role}</Td><Td num>{formatBps(bps)}</Td><Td className="whitespace-normal">{by}</Td></tr>)}
            </Table>
          </Panel>
        </div>
        <Panel title="Your claims" flush><div className="[&>div]:border-0"><RequireWallet reason="Connect a wallet to see what it can claim."><Claims /></RequireWallet></div></Panel>
        <Panel title="Epochs" flush>
          <Load q={q}>
            {(r) => r.epochs.length ? (
              <Table caption="Reward epochs" head={<><Th>Epoch</Th><Th>Status</Th><Th num>Total</Th><Th num>Claimed</Th><Th>Root</Th><Th><span className="sr-only">Details</span></Th></>}>
                {r.epochs.map((e) => (
                  <tr key={e.epoch}>
                    <Td>{e.epoch}</Td>
                    <Td>{e.cancelled ? <Chip tone="danger">Cancelled</Chip> : <TimeLeftChip at={e.claimableAt} />}</Td>
                    <Td num>{money(e.total, 2)}</Td><Td num>{money(e.claimedTotal, 2)}</Td><Td><HashLink hash={e.root} label="root" /></Td>
                    <Td className="text-right"><Button size="sm" variant="ghost" aria-label={`Details of epoch ${e.epoch}`} onClick={() => setEpoch(e.epoch)}>Details</Button></Td>
                  </tr>
                ))}
              </Table>
            ) : <EmptyState title="No epoch has been posted">{r.currentEpoch !== undefined && <>Epoch {formatInt(r.currentEpoch)} is running. </>}After an epoch ends, a list of allocations is posted here. Claims open after a review period in which a wrong list can be cancelled.</EmptyState>}
          </Load>
        </Panel>
      </div>
      <EpochModal epoch={epoch} onClose={() => setEpoch(null)} />
    </>
  );
}
function TimeLeftChip({ at }: { at: number }) {
  const now = useChainNow();
  return now !== null && now >= at ? <Chip tone="ok">Claims open</Chip> : <Chip tone="accent">Under review, <TimeLeft to={at} /></Chip>;
}
