"use client";
import { useState } from "react";
import { ChannelStatus, SessionStatus, enumName, type Hex, type SessionRequest, type WorkDetail } from "@infer/protocol";
import { AddressLink, Button, Chip, Copyable, DemoBadge, EmptyState, HashLink, LinkButton, OperatorBadge, PageHeader, Panel, ProofChip, Table, Td, Th, TimeAgo, TxLink, AuditReport } from "@/components/ui";
import { useApi } from "@/lib/api";
import { formatFlops, formatInt, formatUnix, parseAmount, shortHash } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { ConnectButton, useWallet } from "@/lib/wallet";
import { AmountField, DisputeTable, Facts, Load, money, TextLink, Timeline, TimeLeft, WorkStatus } from "@/features/shared/bits";
import { isHash, same, useChainNow, useRead } from "@/features/shared/chain";
import { EvidencePanel, useChainProof } from "@/features/evidence/panel";
import { CloseChannel } from "./close-channel";

type SessionTuple = readonly [SessionRequest, number, Hex, Hex, bigint, bigint];
type ChannelTuple = readonly [Hex, Hex, Hex, Hex, bigint, bigint, number, bigint, bigint, bigint];

function SessionActions({ id, s }: { id: Hex; s: SessionTuple }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const limits = useRead<readonly [bigint, bigint]>("SessionEscrow", "deadlinesOf", [id]);
  const [req, status, , signer] = s;
  const name = enumName(SessionStatus, status);
  const buyer = same(req.agent, w.address) || same(signer, w.address);
  const submitBy = Number(limits.data?.[0] ?? 0);
  const confirmBy = Number(limits.data?.[1] ?? 0);
  const run = (functionName: string, label: string) => void tx.run({ label, contract: "SessionEscrow", functionName, args: [id] });
  const after = (t: number) => t > 0 && now !== null && now > t;
  const body = name === "Requested" ? (
    <>
      <p>{after(Number(req.acceptDeadline)) ? "No miner accepted in time. Anyone can send the fee back to the buyer." : <>Waiting for a miner. If none accepts in <TimeLeft to={Number(req.acceptDeadline)} />, the fee can be taken back.</>}</p>
      <div className="flex flex-wrap gap-3">
        {buyer && !after(Number(req.acceptDeadline)) && <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => run("cancel", "Cancel request")}>Cancel and refund</Button>}
        {after(Number(req.acceptDeadline)) && <Button size="sm" busy={tx.busy} onClick={() => run("timeout", "Refund fee")}>Refund the fee</Button>}
      </div>
    </>
  ) : name === "Accepted" ? (
    <>
      <p>{after(submitBy) ? "The miner accepted and did not deliver in time. The fee goes back to the buyer and the miner pays a small penalty." : <>The miner has <TimeLeft to={submitBy} /> left to submit a result.</>}</p>
      {after(submitBy) && <div><Button size="sm" busy={tx.busy} onClick={() => run("timeout", "Refund fee")}>Refund the fee</Button></div>}
    </>
  ) : name === "Submitted" ? (
    <>
      <p>{after(confirmBy) ? "The time to confirm is over. Anyone can settle the payment now." : <>The buyer can confirm the result, or dispute it. After <TimeLeft to={confirmBy} /> it can be settled by anyone.</>}</p>
      <p className="text-muted">Confirming settles the payment. It does not end the challenge window, so you can still dispute afterwards.</p>
      <div className="flex flex-wrap gap-3">
        {buyer && <Button size="sm" busy={tx.busy} onClick={() => run("confirm", "Confirm result")}>Confirm and settle</Button>}
        {!buyer && after(confirmBy) && <Button size="sm" busy={tx.busy} onClick={() => run("finalize", "Settle payment")}>Settle</Button>}
      </div>
    </>
  ) : null;
  if (!body) return null;
  return <Panel title="What happens next"><div className="grid gap-4 text-sm">{body}{!w.isConnected && <div><ConnectButton size="sm" /></div>}<TxStatus tx={tx} /></div></Panel>;
}

function ChannelActions({ id, c }: { id: Hex; c: ChannelTuple }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const [add, setAdd] = useState("");
  const [agent, signer, miner, , deposit, expiry, status, , owed, ends] = c;
  const params = useRead<{ challengePeriod: bigint }>("ComputeChannel", "getParams");
  const viaVault = !same(agent, signer);
  const name = enumName(ChannelStatus, status);
  const buyer = same(agent, w.address) || same(signer, w.address);
  const isMiner = same(miner, w.address);
  const amount = parseAmount(add);
  const run = (functionName: string, label: string) => void tx.run({ label, contract: "ComputeChannel", functionName, args: [id] });
  if (name !== "Open" && name !== "Closing") return null;
  const expiredAt = Number(expiry) + Number(params.data?.challengePeriod ?? 0n);
  const overdue = now !== null && !!params.data && now > expiredAt;
  const closable = now !== null && now > Number(ends);
  return (
    <Panel title="What happens next">
      <div className="grid gap-5 text-sm">
        {name === "Open" ? (
          <>
            <p>{overdue ? "This channel ran out. Anyone can return the whole deposit to the buyer." : <>Open for <TimeLeft to={Number(expiry)} done="no longer" />. Turns are paid by signed messages, so the chain only sees the final amount.</>}</p>
            {buyer && !overdue && <CloseChannel id={id} signer={signer} />}
            {buyer && !viaVault && !overdue && (
              <form className="grid max-w-sm gap-3" onSubmit={async (e) => { e.preventDefault(); if (amount && (await tx.run({ label: "Add to deposit", contract: "ComputeChannel", functionName: "topUp", args: [id, amount], approve: { spender: "ComputeChannel", amount } }))) setAdd(""); }}>
                <AmountField label="Add to the deposit" value={add} onChange={setAdd} max={w.tokenBalance} />
                <div><Button type="submit" size="sm" variant="secondary" busy={tx.busy} disabled={!amount}>Add</Button></div>
              </form>
            )}
            {buyer && !overdue && (
              <details className="text-muted"><summary className="cursor-pointer text-fg underline underline-offset-4">The miner does not answer</summary>
                <div className="mt-3 grid gap-3"><p>Start the close yourself. The miner then has a limited time to post your latest signed amount. Whatever it cannot prove comes back to you.</p><div><Button size="sm" variant="secondary" busy={tx.busy} onClick={() => run("closeByAgent", "Start close")}>Close without the miner</Button></div></div>
              </details>
            )}
            {isMiner && !overdue && <div className="grid gap-2"><p className="text-muted">The miner software closes with the last signed state. Giving everything back is only for channels you do not want.</p><div><Button size="sm" variant="ghost" busy={tx.busy} onClick={() => run("releaseByMiner", "Return deposit")}>Return the whole deposit</Button></div></div>}
            {overdue && <div><Button size="sm" busy={tx.busy} onClick={() => run("expire", "Return deposit")}>Return the deposit</Button></div>}
          </>
        ) : (
          <>
            <p>{closable ? "The challenge period is over. Anyone can settle the channel now." : <>Closing. For <TimeLeft to={Number(ends)} /> either side can still post a newer signed state.</>} Proven so far: {money(owed)} of {money(deposit)}.</p>
            <div className="flex flex-wrap gap-3">{closable && <Button size="sm" busy={tx.busy} onClick={() => run("finalizeClose", "Settle channel")}>Settle the channel</Button>}</div>
            {!closable && buyer && <CloseChannel id={id} signer={signer} />}
          </>
        )}
        {!w.isConnected && <div><ConnectButton size="sm" /></div>}
        <TxStatus tx={tx} />
      </div>
    </Panel>
  );
}

function PaymentSplit({ p }: { p: NonNullable<WorkDetail["payment"]> }) {
  const parts = [["Miner", p.minerShare, "bg-accent"], ["Verifiers", p.networkShare, "bg-fg"], ["Audit pool", p.auditShare, "bg-muted"]] as const;
  const gross = BigInt(p.gross);
  return (
    <Panel title="Payment">
      <div className="grid gap-5 text-sm">
        <div aria-hidden className="flex h-4 gap-0.5">{parts.map(([n, v, c]) => <span key={n} className={c} style={{ width: `${gross > 0n ? Number((BigInt(v) * 10_000n) / gross) / 100 : 0}%`, minWidth: 3 }} />)}</div>
        <dl className="grid gap-2">
          {parts.map(([n, v, c]) => <div key={n} className="flex items-baseline justify-between gap-4"><dt className="flex items-baseline gap-2.5"><span aria-hidden className={`size-2 ${c}`} />{n}</dt><dd className="tnum">{money(v, 8)}</dd></div>)}
          <div className="flex justify-between gap-4 border-t border-line pt-2 font-bold"><dt>Paid by the buyer</dt><dd className="tnum">{money(p.gross, 8)}</dd></div>
        </dl>
        <p>
          {p.refunded !== null ? <>Fraud was upheld. {money(p.refunded, 8)} went back to the buyer.</> : p.frozen ? "The miner's share is frozen while a dispute is open." : p.withdrawn ? "The miner has withdrawn its share." : <>The miner&apos;s share is held until {formatUnix(p.releasableAt)}{p.clearedEarly ? ", released early after verifiers cleared the work" : ""}.</>}
        </p>
      </div>
    </Panel>
  );
}

function Detail({ d }: { d: WorkDetail }) {
  const w = useWallet();
  const { proof } = useChainProof(d.id);
  const now = useChainNow();
  const release = useTx();
  const canDispute = proof && now !== null && now <= Number(proof.challengeDeadline) && !d.disputes.some((x) => x.status !== "Resolved") && !(d.payment && d.payment.refunded !== null);
  const earnings = d.payment;
  const releasable = earnings && !earnings.withdrawn && !earnings.frozen && earnings.refunded === null && now !== null && now > earnings.releasableAt;
  const tokens = d.proof;
  return (
    <>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Panel title="Agreement">
          <Facts rows={[
            ["Model", <span key="m" className="flex flex-wrap items-center gap-2">{d.modelId ?? "Unknown name"}<HashLink hash={d.modelHash} label="weights hash" /></span>],
            ["Buyer", <AddressLink key="b" address={d.agent} />], !same(d.signer, d.agent) && ["Session key", <AddressLink key="s" address={d.signer} />],
            ["Miner", d.miner ? <span key="mi" className="flex flex-wrap items-center gap-2"><AddressLink address={d.miner} internal={`/miners/${d.miner}`} />{d.demo && <DemoBadge />}</span> : "None yet"],
            d.kind === "channel" ? ["Deposit", money(d.deposit)] : ["Fee", money(d.amount, 8)],
            d.kind === "channel" && ["Expires", formatUnix(d.expiry)], d.kind === "channel" && ["Paid", money(d.amount, 8)],
            d.kind === "session" && ["Compute requested", formatFlops(d.flops)], !!d.requestCommitment && ["Request hash", <HashLink key="r" hash={d.requestCommitment} label="request hash" />],
            ["Opened", <TimeAgo key="o" at={d.createdAt} />],
          ]} />
        </Panel>
        <Panel title="Proof">
          {tokens ? (
            <Facts rows={[
              ["Transcript root", <Copyable key="t" value={tokens.transcriptRoot} display={<span className="break-all">{tokens.transcriptRoot}</span>} label="transcript root" />],
              ["Fingerprint commitment", <Copyable key="f" value={tokens.fingerprintCommitment} display={<span className="break-all">{tokens.fingerprintCommitment}</span>} label="fingerprint commitment" />],
              ["Signed by", tokens.coSigned ? "Buyer and miner" : <span key="c" className="text-danger">The miner only. The buyer did not co-sign</span>],
              ["Turns", formatInt(tokens.turns)], ["Tokens", `${formatInt(tokens.inputTokens)} in, ${formatInt(tokens.outputTokens)} out`],
              ["Compute", <span key="p" title="Estimated as 2 x parameters x tokens">{formatFlops(tokens.flopsUsed)}, estimated</span>], ["Recorded", formatUnix(tokens.submittedAt)],
              ["Challenge window left", <TimeLeft key="w" to={tokens.challengeDeadline} done="Closed" />],
            ]} />
          ) : <p className="text-sm text-muted">Nothing is recorded yet. {d.kind === "channel" ? "A channel records its transcript root when it closes." : "The miner records the transcript root with its result."}</p>}
        </Panel>
      </div>
      <div className="grid items-start gap-6 lg:grid-cols-2">
        {earnings ? <PaymentSplit p={earnings} /> : <Panel title="Payment"><p className="text-sm text-muted">Not settled yet. When it is, 85% goes to the miner, 14% to verifiers and 1% to audits at the default split.</p></Panel>}
        <EvidencePanel workId={d.id} modelHash={d.modelHash} attested={d.evidence.attestedBy.length} unavailable={d.evidence.unavailable} />
      </div>
      {releasable && w.isConnected && (
        <Panel title="Release the miner's share"><div className="grid gap-4 text-sm"><p>The window has closed. Anyone can send the held share to the miner.</p><div><Button size="sm" variant="secondary" busy={release.busy} onClick={() => void release.run({ label: "Release share", contract: "EarningsVault", functionName: "withdraw", args: [d.id] })}>Send it to the miner</Button></div><TxStatus tx={release} /></div></Panel>
      )}
      <Panel title="Sampled audits" flush>
        {d.audits.length ? (
          <Table caption="Audits" head={<><Th>Turn</Th><Th>Result</Th><Th>Reason</Th><Th>When</Th><Th>Transaction</Th></>}>
            {d.audits.map((a) => <tr key={a.txHash + a.turnIndex}><Td>{a.turnIndex}</Td><Td><span className="flex gap-2"><Chip tone={a.pass ? "ok" : "danger"}>{a.pass ? "Pass" : "Fail"}</Chip>{a.operatorAdjudicated && <OperatorBadge />}</span></Td><Td><span className="block w-64 whitespace-normal sm:w-96">{a.reason}</span></Td><Td><TimeAgo at={a.at} /></Td><Td><TxLink hash={a.txHash} /></Td></tr>)}
          </Table>
        ) : <EmptyState title="Not picked for an audit">Only a sample of work is re-checked. You can check the evidence yourself above, or open a dispute.</EmptyState>}
      </Panel>
      <Panel title="Disputes" flush actions={canDispute && <LinkButton size="sm" variant="secondary" href={`/disputes?work=${d.id}`}>Open a dispute</LinkButton>}>
        {d.disputes.length ? <DisputeTable items={d.disputes} caption="Disputes about this work" /> : <EmptyState title="No disputes">{canDispute ? "Anyone can challenge this work until its window closes. The paying buyer needs no bond for the first dispute." : proof ? "The challenge window is closed." : "Work can be challenged after its proof is recorded."}</EmptyState>}
      </Panel>
      <Panel title="Timeline"><Timeline events={d.timeline} /></Panel>
    </>
  );
}

export function WorkPage({ id }: { id: string }) {
  const ok = isHash(id);
  const q = useApi<WorkDetail>(ok ? `/v1/sessions/${id}` : null, { refetchInterval: 4_000 });
  const s = useRead<SessionTuple>("SessionEscrow", "sessionOf", ok ? [id] : null, { refetchInterval: 4_000 });
  const c = useRead<ChannelTuple>("ComputeChannel", "channelOf", ok ? [id] : null, { refetchInterval: 4_000 });
  const session = s.data && s.data[1] !== SessionStatus.None ? s.data : null;
  const channel = c.data && c.data[6] !== ChannelStatus.None ? c.data : null;
  const kind = channel || q.data?.kind === "channel" ? "Channel" : "Session";
  const status = session ? enumName(SessionStatus, session[1]) : channel ? enumName(ChannelStatus, channel[6]) : q.data?.status;
  const missing = !ok || (s.data && c.data && !session && !channel && q.error?.status === 404);
  if (missing) return <><PageHeader title="Session" /><Panel flush><EmptyState title="No session or channel with this id" action={<LinkButton size="sm" href="/inference">Start one</LinkButton>}>{ok ? "The chain has no record of it. Check that the id is from this network." : "An id is 0x followed by 64 hex characters."}</EmptyState></Panel></>;
  return (
    <>
      <PageHeader
        title={`${kind} ${shortHash(id)}`}
        badges={<><AuditReport />{status && status !== "None" && <WorkStatus status={status as WorkDetail["status"]} />}{q.data && q.data.proofStatus && <ProofChip status={q.data.proofStatus} challengeDeadline={q.data.challengeDeadline} />}{q.data?.demo && <DemoBadge />}</>}
        description={<>Work is spot-checked. A recorded proof can be challenged, it is not a promise that the answer is right. <TextLink href="/docs/verification">What is checked</TextLink></>}
      />
      <div className="grid gap-6">
        {session && <SessionActions id={id} s={session} />}
        {channel && <ChannelActions id={id} c={channel} />}
        {q.error?.status === 404 && !q.data ? (
          <Panel flush><EmptyState title="Waiting for the indexer">This is on-chain. Its history appears here a few seconds after the indexer reads the block.</EmptyState></Panel>
        ) : <Load q={q} lines={8}>{(d) => <Detail d={d} />}</Load>}
      </div>
    </>
  );
}
