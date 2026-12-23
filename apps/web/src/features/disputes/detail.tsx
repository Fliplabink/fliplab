"use client";
import { useState } from "react";
import { Claim, DisputeStatus, Verdict, enumName, merkleProof, prefixRoot, transcriptLeafTypedData, type DisputeDetail, type DisputeSummary, type EvidenceReport, type Hex } from "@infer/protocol";
import { AddressLink, Button, Copyable, EmptyState, HashLink, LinkButton, OperatorBadge, PageHeader, Panel, AuditReport } from "@/components/ui";
import { useApi } from "@/lib/api";
import { chain } from "@/lib/chain";
import { getDeployment } from "@/lib/deployment";
import { explainError } from "@/lib/errors";
import { formatUnix, shortHash } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { ConnectButton, useWallet } from "@/lib/wallet";
import { claimText, disputeStatusText, Facts, money, Timeline, TimeLeft, VerdictChip } from "@/features/shared/bits";
import { isHash, same, useChainNow, useRead } from "@/features/shared/chain";
import { EvidencePanel, useChainProof, useEvidenceCheck } from "@/features/evidence/panel";

type OnChain = { workId: Hex; challenger: Hex; miner: Hex; agent: Hex; turnIndex: number; claim: number; status: number; verdict: number; bond: bigint; openedAt: bigint; deadline: bigint; executableAt: bigint; evidenceHash: Hex; lo: number; hi: number };
type Progress = { minerMid: Hex; bisected: boolean; overturned: boolean };
const ZERO = /^0x0+$/;

/** Actions open to the connected wallet at this point of the dispute. */
function Actions({ id, d }: { id: Hex; d: OnChain }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const { proof } = useChainProof(d.workId);
  const ev = useEvidenceCheck(d.workId, proof);
  const progress = useRead<Progress>("DisputeManager", "progressOf", [id], { refetchInterval: 4_000 });
  const gone = useRead<boolean>("EvidenceStore", "isUnavailable", [d.workId]);
  const [error, setError] = useState<string | null>(null);
  const status = enumName(DisputeStatus, d.status);
  const claim = enumName(Claim, d.claim);
  const late = now !== null && now > Number(d.deadline);
  const miner = same(w.address, d.miner);
  const challenger = same(w.address, d.challenger);
  const call = (functionName: string, label: string, args: unknown[] = [id]) => tx.run({ label, contract: "DisputeManager", functionName, args });
  const load = async (): Promise<EvidenceReport | null> => {
    setError(null);
    const r = ev.report ?? (await ev.download());
    if (r && !r.ok) setError("The downloaded evidence does not match the on-chain record, so no answer can be built from it.");
    return r?.ok ? r : null;
  };
  const respond = async () => {
    try {
      const r = await load();
      const turn = Number(d.turnIndex);
      const entry = r?.entries[turn];
      if (!r?.bundle || !entry || !w.walletClient) return;
      const signature = await w.walletClient.signTypedData({ ...transcriptLeafTypedData({ chainId: chain.id, contract: getDeployment()!.contracts.DisputeManager }, r.leaves[turn]!), account: w.walletClient.account });
      await call("respond", "Respond to dispute", [id, entry, merkleProof(r.leaves, turn), signature]);
    } catch (e) {
      setError(explainError(e));
    }
  };
  const bisect = async () => {
    const r = await load();
    if (r) await call("bisect", "Post midpoint", [id, prefixRoot(r.leaves, d.lo + Math.floor((d.hi - d.lo) / 2))]);
  };
  const minerMoves = !progress.data || ZERO.test(progress.data.minerMid);
  const canBisect = status === "AwaitingResponse" && !late && progress.data && !progress.data.bisected && Number(proof?.result.turns ?? 0) > 1 && claim !== "FailedAudit" && claim !== "EvidenceUnavailable" && (challenger || (miner && claim === "BadTranscript"));
  const executable = status === "VerdictPending" && now !== null && now >= Number(d.executableAt);
  return (
    <Panel title="What happens next">
      <div className="grid gap-4 text-sm">
        {status === "AwaitingResponse" && (late
          ? <p>The miner did not answer in time. Anyone can record that as a fraud verdict. The appeal window still applies before any stake is taken.</p>
          : <p>The miner has <TimeLeft to={Number(d.deadline)} /> to answer with the recorded turn, its place in the transcript, and the fingerprints.</p>)}
        {status === "Bisecting" && <p>Turns {d.lo} to {d.hi - 1} are in question. {late ? `${minerMoves ? "The miner" : "The challenger"} missed the deadline and loses.` : <>{minerMoves ? "The miner" : "The challenger"} posts the root of the first {d.lo + Math.floor((d.hi - d.lo) / 2)} turns next, within <TimeLeft to={Number(d.deadline)} />.</>}</p>}
        {status === "AwaitingVerdict" && <p>The miner answered. Verifiers now re-run turn {d.turnIndex} and compare fingerprints. {late ? "No verdict came in time, so anyone can close the dispute with no fault on either side." : <>If no verdict arrives in <TimeLeft to={Number(d.deadline)} />, the dispute can be closed with no fault.</>}</p>}
        {status === "VerdictPending" && <p>{executable ? "The appeal window is over. Anyone can carry out the verdict." : <>Appeals are open for another <TimeLeft to={Number(d.executableAt)} />. Only public evidence can overturn the verdict.</>}</p>}
        {status === "Resolved" && <p>This dispute is closed. Nothing is left to do.</p>}
        <div className="flex flex-wrap gap-3">
          {status === "AwaitingResponse" && !late && miner && <Button size="sm" busy={tx.busy || ev.busy} onClick={() => void respond()}>Answer with the evidence</Button>}
          {canBisect && <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => void call("startBisection", "Start bisection")}>Narrow down to one turn</Button>}
          {status === "Bisecting" && !late && ((minerMoves && miner) || (!minerMoves && challenger)) && <Button size="sm" busy={tx.busy || ev.busy} onClick={() => void bisect()}>Post midpoint root</Button>}
          {["AwaitingResponse", "Bisecting", "AwaitingVerdict"].includes(status) && late && w.isConnected && <Button size="sm" busy={tx.busy} onClick={() => void call("resolveTimeout", "Record missed deadline")}>Record the missed deadline</Button>}
          {["AwaitingResponse", "Bisecting", "AwaitingVerdict"].includes(status) && gone.data && w.isConnected && <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => void call("resolveUnavailable", "Record missing evidence")}>Record missing evidence</Button>}
          {executable && w.isConnected && <Button size="sm" busy={tx.busy} onClick={() => void call("execute", "Carry out verdict")}>Carry out the verdict</Button>}
          {!w.isConnected && status !== "Resolved" && <ConnectButton size="sm" />}
        </div>
        {(error ?? ev.error) && <p role="alert" className="text-danger">{error ?? ev.error}</p>}
        <TxStatus tx={tx} />
      </div>
    </Panel>
  );
}

export function DisputePage({ id }: { id: string }) {
  const ok = isHash(id);
  const q = useApi<DisputeDetail>(ok ? `/v1/disputes/${id}` : null, { refetchInterval: 4_000 });
  const c = useRead<OnChain>("DisputeManager", "disputeOf", ok ? [id] : null, { refetchInterval: 4_000 });
  const live = c.data && c.data.status !== DisputeStatus.None ? c.data : null;
  if (!ok || (c.data && !live)) return <><PageHeader title="Dispute" /><Panel flush><EmptyState title="No dispute with this id" action={<LinkButton size="sm" href="/disputes">All disputes</LinkButton>}>Check that the id is complete and from this network.</EmptyState></Panel></>;
  const a = q.data;
  // The chain decides the state. The indexer adds the reasons and the history.
  const status = live ? enumName(DisputeStatus, live.status) as DisputeSummary["status"] : a?.status;
  const verdict = live ? enumName(Verdict, live.verdict) : a?.verdict;
  const claim = live ? enumName(Claim, live.claim) : a?.claim;
  const base = live ?? a;
  return (
    <>
      <PageHeader title={`Dispute ${shortHash(id)}`} badges={<><AuditReport />{status && verdict && <VerdictChip d={{ status, verdict }} />}{a?.operatorAdjudicated && <OperatorBadge />}</>} description={claim && status ? `${claimText[claim]}. ${disputeStatusText[status]}.` : undefined} />
      <div className="grid gap-6">
        {live && <Actions id={id} d={live} />}
        <div className="grid items-start gap-6 lg:grid-cols-2">
          <Panel title="Claim">
            {base ? <Facts rows={[
              ["About", <HashLink key="w" hash={base.workId} href={`/sessions/${base.workId}`} label="session or channel id" />], ["Turn", String(base.turnIndex)],
              ["Challenger", <AddressLink key="c" address={base.challenger} />], ["Miner", <AddressLink key="m" address={base.miner} internal={`/miners/${base.miner}`} />],
              ["Bond", BigInt(base.bond) === 0n ? "None needed" : money(base.bond)], ["Opened", formatUnix(Number(base.openedAt))],
            ]} /> : <p className="text-sm text-muted">Reading the dispute from the chain.</p>}
          </Panel>
          <Panel title="Verdict and reasons">
            <div className="grid gap-4 text-sm">
              {verdict === "None" || !verdict ? <p className="text-muted">{status === "Resolved" ? "Closed without a verdict. Neither side was found at fault, and any bond went back." : "No verdict yet. When one is posted, its reason is public and shows here."}</p> : (
                <>
                  <p className="font-bold">{verdict === "Fraud" ? "Fraud upheld" : "Frivolous claim"}{status === "VerdictPending" ? ", not carried out yet" : ""}</p>
                  <p>{a?.reason ? <><span className="text-muted">Reason: </span>{a.reason}</> : <span className="text-muted">The reason appears once the indexer has read the block.</span>}</p>
                  {a?.overturned && <p className="border-l-2 border-accent pl-4">Overturned on appeal, {formatUnix(a.overturned.at)}. New verdict: {a.overturned.verdict === "Fraud" ? "fraud upheld" : "frivolous"}. Reason: {a.overturned.reason}</p>}
                  {live && !ZERO.test(live.evidenceHash) && <p><span className="text-muted">Evidence </span><Copyable value={live.evidenceHash} display={shortHash(live.evidenceHash, 10, 8)} label="evidence hash" /></p>}
                </>
              )}
              {status === "Resolved" && a && verdict !== "None" && (
                <Facts rows={[["Stake taken", money(a.slashed ?? "0")], ["Returned to the buyer", money(a.refunded ?? "0", 8)], ["Paid to the challenger", money(a.bounty ?? "0")], ["Bond", BigInt(a.bond) === 0n ? "None" : verdict === "Fraud" ? "Returned to the challenger" : "Paid to the audit pool"]]} />
              )}
            </div>
          </Panel>
        </div>
        {base && <EvidencePanel workId={base.workId} />}
        <Panel title="Timeline"><Timeline events={a?.timeline ?? []} /></Panel>
      </div>
    </>
  );
}
