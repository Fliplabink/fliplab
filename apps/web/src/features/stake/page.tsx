"use client";
import { homeChain, isOwnChain } from "@/lib/chain";
import { useState } from "react";
import { params } from "@infer/config";
import { AddressLink, Button, Chip, EmptyState, Field, Input, LinkButton, OperatorBadge, PageHeader, Panel, Stat, Table, Tabs, Td, Th, AuditReport } from "@/components/ui";
import type { VerifierItem } from "@infer/protocol";
import { formatDuration, parseAmount } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { AmountField, Facts, Load, LoadMore, money, TextLink, TimeLeft } from "@/features/shared/bits";
import { isAddr, useChainNow, usePages, useRead } from "@/features/shared/chain";

function StakerForms() {
  const w = useWallet();
  const me = w.address!;
  const now = useChainNow();
  const add = useTx();
  const out = useTx();
  const [amount, setAmount] = useState("");
  const [leave, setLeave] = useState("");
  const staked = useRead<bigint>("StakingPool", "stakedOf", [me]);
  const earned = useRead<bigint>("StakingPool", "earned", [me]);
  const pending = useRead<readonly [bigint, bigint]>("StakingPool", "pendingUnstakeOf", [me]);
  const delay = useRead<bigint>("StakingPool", "stakerUnstakeDelay");
  const inAmount = parseAmount(amount);
  const outAmount = parseAmount(leave);
  const wait = delay.data === undefined ? null : formatDuration(Number(delay.data));
  const waiting = pending.data && pending.data[0] > 0n;
  const unlocked = waiting && now !== null && now >= Number(pending.data![1]);
  return (
    <div className="grid gap-6">
      <Panel>
        <div className="grid gap-6 sm:grid-cols-3">
          <Stat label="You have staked" value={staked.data === undefined ? null : money(staked.data)} />
          <Stat label="Rewards to claim" value={earned.data === undefined ? null : money(earned.data)} hint="Only when the reserve is funded and releases" />
          <Stat label="Leaving" value={pending.data === undefined ? null : waiting ? money(pending.data[0]) : "Nothing"} hint={waiting ? <>Can be withdrawn {unlocked ? "now" : <>in <TimeLeft to={Number(pending.data![1])} /></>}</> : undefined} />
        </div>
        <div className="mt-6 flex flex-wrap gap-3">
          <Button size="sm" variant="secondary" busy={out.busy} disabled={!earned.data} onClick={() => void out.run({ label: "Claim rewards", contract: "StakingPool", functionName: "claim" })}>Claim rewards</Button>
          {waiting && <Button size="sm" variant="secondary" busy={out.busy} disabled={!unlocked} onClick={() => void out.run({ label: "Withdraw stake", contract: "StakingPool", functionName: "withdraw" })}>Withdraw {money(pending.data![0])}</Button>}
        </div>
      </Panel>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Panel title="Stake">
          <form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); if (inAmount && (await add.run({ label: "Stake", contract: "StakingPool", functionName: "stake", args: [inAmount], approve: { spender: "StakingPool", amount: inAmount } }))) setAmount(""); }}>
            <AmountField label="Amount to stake" value={amount} onChange={setAmount} max={w.tokenBalance} />
            <p className="text-xs text-muted">Getting it back takes {wait ?? "a waiting period"}. Staked tokens cannot be slashed, and they cannot be lent to a miner or verifier.</p>
            <div><Button type="submit" busy={add.busy} disabled={!inAmount || (w.tokenBalance !== undefined && inAmount > w.tokenBalance)}>Stake</Button></div>
            <TxStatus tx={add} />
          </form>
        </Panel>
        <Panel title="Unstake">
          <form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); if (outAmount && (await out.run({ label: "Start unstaking", contract: "StakingPool", functionName: "requestUnstake", args: [outAmount] }))) setLeave(""); }}>
            <AmountField label="Amount to unstake" value={leave} onChange={setLeave} max={staked.data} maxLabel="Staked" />
            <p className="text-xs text-muted">It stops earning at once.{waiting ? " You already have an amount on the way out. Adding to it restarts the wait for all of it." : ""}</p>
            <div><Button type="submit" variant="secondary" busy={out.busy} disabled={!outAmount || (staked.data !== undefined && outAmount > staked.data)}>Start unstaking</Button></div>
            <TxStatus tx={out} />
          </form>
        </Panel>
      </div>
    </div>
  );
}

type VerifierInfo = { state: number; approved: boolean; signingKey: `0x${string}`; stake: bigint; withdrawableAt: bigint };
function VerifierForms() {
  const w = useWallet();
  const me = w.address!;
  const tx = useTx();
  const now = useChainNow();
  const [key, setKey] = useState("");
  const [stake, setStake] = useState("");
  const info = useRead<VerifierInfo>("VerifierRegistry", "verifierOf", [me]);
  const fees = useRead<bigint>("VerifierRegistry", "claimableFees", [me]);
  const p = useRead<{ minVerifierStake: bigint }>("VerifierRegistry", "getParams");
  const active = useRead<boolean>("VerifierRegistry", "isActiveVerifier", [me]);
  const keyOk = isAddr(key.trim());
  const amount = stake === "" ? p.data?.minVerifierStake : parseAmount(stake);
  if (info.data && Number(info.data.state) !== 0) {
    const leaving = Number(info.data.withdrawableAt) > 0;
    return (
      <div className="grid gap-5">
        <Facts rows={[["Status", active.data ? <Chip key="s" tone="ok">Active</Chip> : leaving ? "Leaving" : info.data.approved ? "Approved, not active" : "Waiting for the governor's approval"], ["Stake", money(info.data.stake)], ["Signing key", <AddressLink key="k" address={info.data.signingKey} />], ["Fees to claim", fees.data === undefined ? "—" : money(fees.data)], leaving && ["Stake can be withdrawn", <TimeLeft key="w" to={Number(info.data.withdrawableAt)} done="now" />]]} />
        <div className="flex flex-wrap gap-3">
          <Button size="sm" busy={tx.busy} disabled={!fees.data} onClick={() => void tx.run({ label: "Claim fees", contract: "VerifierRegistry", functionName: "claimFees" })}>Claim fees</Button>
          {leaving
            ? <Button size="sm" variant="secondary" busy={tx.busy} disabled={now === null || now < Number(info.data.withdrawableAt)} onClick={() => void tx.run({ label: "Withdraw stake", contract: "VerifierRegistry", functionName: "withdrawStake" })}>Withdraw stake</Button>
            : <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => void tx.run({ label: "Start unstaking", contract: "VerifierRegistry", functionName: "requestUnstake" })}>Start unstaking</Button>}
        </div>
        <TxStatus tx={tx} />
      </div>
    );
  }
  return (
    <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (keyOk && amount) void tx.run({ label: "Register verifier", contract: "VerifierRegistry", functionName: "register", args: [key.trim(), amount], approve: { spender: "VerifierRegistry", amount } }); }}>
      <Field label="Signing key address" hint="The address your auditor signs verdicts with. Keep it apart from this wallet." error={key && !keyOk ? "Enter a full 0x address." : undefined}><Input value={key} onChange={(e) => setKey(e.target.value)} placeholder="0x…" /></Field>
      <AmountField label="Stake" optional value={stake} onChange={setStake} max={w.tokenBalance} hint={p.data ? `At least ${money(p.data.minVerifierStake)}. Leave empty to stake exactly that.` : undefined} />
      <p className="text-xs text-muted">The governor has to approve each verifier for now. Signing two different verdicts for the same dispute loses the stake.</p>
      <div><Button type="submit" busy={tx.busy} disabled={!keyOk || !amount || (p.data && amount < p.data.minVerifierStake)}>Register as a verifier</Button></div>
      <TxStatus tx={tx} />
    </form>
  );
}

function Verifiers() {
  const q = usePages<VerifierItem>("/v1/verifiers");
  const operator = useRead<boolean>("VerifierRegistry", "isOperatorAdjudicated");
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <Panel title="Your verifier"><RequireWallet><VerifierForms /></RequireWallet></Panel>
      <Panel title="Registered verifiers" flush actions={operator.data && <OperatorBadge />}>
        {operator.data && <p className="border-b border-line px-4 py-3 text-sm text-muted sm:px-5">Fewer than {params.verifier.minSetSize} verifiers are active, so the operator&apos;s own key decides audits and disputes for now.</p>}
        <Load q={q}>
          {(items) => items.length ? (
            <Table caption="Verifiers" head={<><Th>Verifier</Th><Th>Approved</Th><Th num>Stake</Th><Th num>Fees claimed</Th></>}>
              {items.map((v) => <tr key={v.address}><Td><AddressLink address={v.address} /></Td><Td>{v.approved ? "Yes" : "Not yet"}</Td><Td num>{money(v.stake, 0)}</Td><Td num>{money(v.feesClaimed)}</Td></tr>)}
            </Table>
          ) : <EmptyState title="No verifier has registered">Register one on this page, then ask the governor to approve it.</EmptyState>}
        </Load>
        <LoadMore q={q} />
      </Panel>
    </div>
  );
}

export function StakePage() {
  const total = useRead<bigint>("StakingPool", "totalStaked");
  const reserve = useRead<bigint>("RewardReserve", "reserveBalance");
  return (
    <>
      <PageHeader title="Stake" badges={<AuditReport />} description={`Stakers share 5% of what the reward reserve releases. ${isOwnChain ? "This is not the stake of validators, which make the blocks." : `The reserve is empty and pays nothing for now: daily rewards start on ${homeChain.name}.`}`} actions={<><LinkButton href="/miner" variant="secondary">Stake as a miner</LinkButton></>} />
      <Tabs label="Kinds of stake" items={[
        { id: "staker", label: "Staking pool", content: (
          <div className="grid gap-6">
            <p className="text-sm text-muted">Pool total <span className="text-fg tnum">{total.data === undefined ? "—" : money(total.data)}</span>. {reserve.data === 0n && <>Reward reserve not funded, so staking pays nothing right now. </>}<TextLink href="/rewards">Reserve and schedule</TextLink></p>
            <RequireWallet reason="Connect a wallet to stake or withdraw."><StakerForms /></RequireWallet>
          </div>
        ) },
        { id: "verifier", label: "Verifiers", content: <Verifiers /> },
      ]} />
    </>
  );
}
