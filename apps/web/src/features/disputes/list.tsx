"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { parseEventLogs, type Abi } from "viem";
import { Claim, type DisputeSummary, type Hex, type SlashItem } from "@infer/protocol";
import { Button, EmptyState, Field, HashLink, Input, AddressLink, PageHeader, Panel, Select, Table, Tabs, Td, Th, TimeAgo, TxLink, AuditReport } from "@/components/ui";
import { getContracts } from "@/lib/deployment";
import { formatInt } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { claimText, DisputeTable, Facts, Load, LoadMore, money, TextLink, TimeLeft } from "@/features/shared/bits";
import { isHash, same, useChainNow, usePages, useRead } from "@/features/shared/chain";
import { useChainProof } from "@/features/evidence/panel";
import { claims } from "./claims";
import { ClaimsAndBonds, HowDisputesRun } from "./how";

const ZERO = /^0x0+$/;

function OpenForm({ work: startWork, turn: startTurn }: { work: string; turn: string }) {
  const router = useRouter();
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const [work, setWork] = useState(startWork);
  const [turn, setTurn] = useState(startTurn || "0");
  const [claim, setClaim] = useState<(typeof claims)[number]["id"]>("WrongModel");
  const id = isHash(work.trim()) ? (work.trim() as Hex) : null;
  const { proof, isFetched } = useChainProof(id);
  const active = useRead<Hex>("DisputeManager", "activeDisputeOf", id ? [id] : null);
  const used = useRead<boolean>("DisputeManager", "freeDisputeUsed", id ? [id] : null);
  const verifier = useRead<boolean>("VerifierRegistry", "isActiveVerifier", w.address ? [w.address] : null);
  const challenge = useRead<bigint>("DisputeManager", "challengeBond");
  const index = /^\d{1,9}$/.test(turn) ? Number(turn) : null;
  const buyer = proof && (same(proof.agent, w.address) || same(proof.signer, w.address));
  const bond = !proof || used.data === undefined || challenge.data === undefined ? undefined : (buyer && !used.data) || verifier.data ? 0n : challenge.data;
  const closed = proof && now !== null && now > Number(proof.challengeDeadline);
  const running = active.data && !ZERO.test(active.data) ? active.data : null;
  const turns = proof ? Number(proof.result.turns) : 0;
  const badTurn = proof && (index === null || index >= turns);
  const ready = proof && !closed && !running && !badTurn && bond !== undefined && index !== null;
  return (
    <form
      className="grid gap-5"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!ready) return;
        const done = await tx.run({ label: "Open dispute", contract: "DisputeManager", functionName: "openDispute", args: [id, index, Claim[claim], bond], approve: { spender: "DisputeManager", amount: bond! } });
        if (!done) return;
        const logs = parseEventLogs({ abi: getContracts()!.DisputeManager.abi as Abi, logs: done.receipt.logs, eventName: "DisputeOpened" }) as unknown as { args: { disputeId: Hex } }[];
        router.push(`/disputes/${logs[0]?.args.disputeId ?? (done.result as Hex)}`);
      }}
    >
      <Field label="Session or channel id" error={work && !id ? "An id is 0x followed by 64 hex characters." : id && isFetched && !proof ? "No proof is recorded for this id, so there is nothing to dispute yet." : closed ? "The challenge window for this work is closed." : undefined}><Input value={work} onChange={(e) => setWork(e.target.value)} placeholder="0x…" /></Field>
      {running && <p role="alert" className="text-sm text-danger">A dispute about this work is already open. <TextLink href={`/disputes/${running}`}>See it</TextLink></p>}
      {proof && !closed && <Facts rows={[["Miner", <AddressLink key="m" address={proof.miner} internal={`/miners/${proof.miner}`} />], ["Turns recorded", formatInt(turns)], ["Window closes", <>in <TimeLeft to={Number(proof.challengeDeadline)} /></>]]} />}
      <Field label="Turn" hint="Turns count from 0" error={badTurn && turn ? `This work has turns 0 to ${turns - 1}.` : undefined}><Input inputMode="numeric" value={turn} onChange={(e) => setTurn(e.target.value.trim())} /></Field>
      <Field label="Claim" hint={claims.find((c) => c.id === claim)?.help}><Select value={claim} onChange={(e) => setClaim(e.target.value as typeof claim)}>{claims.map((c) => <option key={c.id} value={c.id}>{claimText[c.id]}</option>)}</Select></Field>
      <div className="border border-line-strong p-4 text-sm">
        <p className="font-bold">Bond: {bond === undefined ? "enter an id first" : bond === 0n ? "none" : money(bond)}</p>
        <p className="mt-1 text-muted">{bond === 0n ? (buyer ? "Your first dispute about work you paid for needs no bond." : "Active verifiers post no bond.") : "If the claim is judged frivolous, the bond goes to the audit pool. If fraud is upheld, you get it back."}</p>
      </div>
      <div><Button type="submit" busy={tx.busy} disabled={!ready}>{bond ? "Post bond and open" : "Open dispute"}</Button></div>
      <TxStatus tx={tx} />
    </form>
  );
}

function List() {
  const q = usePages<DisputeSummary>("/v1/disputes", { refetchInterval: 6_000 });
  const slashes = usePages<SlashItem>("/v1/slashes");
  const table = (items: DisputeSummary[], caption: string, empty: string, help: string) => items.length ? <DisputeTable items={items} caption={caption} /> : <EmptyState title={empty}>{help}</EmptyState>;
  return (
    <Tabs label="Disputes and slashes" items={[
      { id: "open", label: "Open", content: <Panel flush><Load q={q}>{(d) => table(d.filter((x) => x.status !== "Resolved"), "Open disputes", "No open disputes", "If you doubt an answer you paid for, check its evidence on the session page first, then open a dispute here.")}</Load><LoadMore q={q} /></Panel> },
      { id: "done", label: "Resolved", content: <Panel flush><Load q={q}>{(d) => table(d.filter((x) => x.status === "Resolved"), "Resolved disputes", "No resolved disputes", "Verdicts stay listed here with their public reasons.")}</Load><LoadMore q={q} /></Panel> },
      { id: "slashes", label: "Stake taken", content: (
        <Panel flush>
          <Load q={slashes}>{(s) => s.length ? (
            <Table caption="Slashes" head={<><Th>When</Th><Th>Miner</Th><Th>Cause</Th><Th num>Amount</Th><Th>Work</Th><Th>Transaction</Th></>}>
              {s.map((x) => <tr key={x.txHash + x.workId}><Td><TimeAgo at={x.at} /></Td><Td><AddressLink address={x.miner} internal={`/miners/${x.miner}`} copy={false} /></Td><Td>{x.liveness ? "Did not deliver" : "Fraud upheld"}</Td><Td num>{money(x.amount)}</Td><Td><HashLink hash={x.workId} href={`/sessions/${x.workId}`} copy={false} /></Td><Td><TxLink hash={x.txHash} /></Td></tr>)}
            </Table>
          ) : <EmptyState title="No stake has been taken">Upheld fraud takes the whole stake. Accepting a session and not delivering takes a small part.</EmptyState>}</Load>
          <LoadMore q={slashes} />
        </Panel>
      ) },
    ]} />
  );
}

export function DisputesPage({ work, turn }: { work: string; turn: string }) {
  const w = useWallet();
  return (
    <>
      <PageHeader title="Disputes" badges={<AuditReport />} description={<>Anyone can challenge recorded work until its window closes. A miner that is caught, or stays silent, loses its stake. <TextLink href="/docs/disputes">All the rules</TextLink></>} />
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] xl:grid-rows-[auto_1fr]">
        <div className="min-w-0"><List /></div>
        <div className="grid min-w-0 gap-6 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          <Panel title="Open a dispute"><RequireWallet reason="Connect a wallet to challenge work."><OpenForm work={work} turn={turn} /></RequireWallet></Panel>
          {!w.isConnected && <ClaimsAndBonds />}
        </div>
        <HowDisputesRun />
      </div>
    </>
  );
}
