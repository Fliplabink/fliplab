"use client";
import { useMemo, useState } from "react";
import { bytesToHex, parseEventLogs, type Abi } from "viem";
import { hashlockOf, verifyPreimage, type DealItem, type Hex } from "@infer/protocol";
import { isDenied } from "@infer/config";
import { AddressLink, Button, Chip, Copyable, EmptyState, Field, HashLink, Input, Modal, PageHeader, Panel, Select, Table, Td, Th, AuditReport } from "@/components/ui";
import { getContracts, getDeployment } from "@/lib/deployment";
import { formatAmount, parseAmount } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { brand } from "@/config/brand";
import { AmountField, Load, LoadMore, TextLink, TimeLeft } from "@/features/shared/bits";
import { isAddr, isHash, same, useChainNow, usePages, useRead } from "@/features/shared/chain";

type Token = { address: Hex; symbol: string; decimals: number };
export function useTokens(): Token[] {
  return useMemo(() => {
    const d = getDeployment();
    if (!d) return [];
    return [{ address: d.contracts.InferenceToken, symbol: brand.token.ticker, decimals: brand.token.decimals }, ...d.dealTokens].filter((t) => !isDenied(t.address));
  }, []);
}
const show = (tokens: Token[], address: Hex, amount: string | bigint) => {
  const t = tokens.find((x) => same(x.address, address));
  return t ? formatAmount(amount, { decimals: t.decimals, symbol: t.symbol }) : `${amount.toString()} base units`;
};

const hours = [["1", "1 hour"], ["6", "6 hours"], ["24", "1 day"], ["72", "3 days"], ["168", "7 days"], ["720", "30 days"]] as const;

export type DealTerms = { hashlock: string; to: string; token: string; amount: string };
function NewDeal({ onDone, terms }: { onDone: () => void; terms: DealTerms }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const tokens = useTokens();
  const [mode, setMode] = useState<"make" | "given">(terms.hashlock ? "given" : "make");
  const [secret, setSecret] = useState<Hex | null>(null);
  const [saved, setSaved] = useState(false);
  const [given, setGiven] = useState(terms.hashlock);
  const [to, setTo] = useState(terms.to);
  const [token, setToken] = useState(terms.token || (tokens[0]?.address ?? ""));
  const [amount, setAmount] = useState(terms.amount);
  const [hoursLeft, setHours] = useState("24");
  const [locked, setLocked] = useState<Hex | null>(null);
  const t = tokens.find((x) => same(x.address, token));
  const balance = useRead<bigint>("InferenceToken", "balanceOf", t && w.address && same(t.address, tokens[0]?.address) ? [w.address] : null);
  const value = parseAmount(amount, t?.decimals ?? 18);
  const hashlock = mode === "make" ? (secret ? hashlockOf(secret) : null) : isHash(given.trim()) ? (given.trim() as Hex) : null;
  const toOk = isAddr(to.trim()) && !same(to.trim(), getDeployment()?.contracts.HashlockEscrow);
  const ready = hashlock && toOk && value && t && now !== null && (mode === "given" || saved);

  if (locked)
    return (
      <div className="grid justify-items-start gap-4 text-sm">
        <p className="font-bold">Tokens locked</p>
        <p>Deal id <Copyable value={locked} display={<span className="break-all">{locked}</span>} label="deal id" /></p>
        {mode === "make" && secret && <p>The receiver can only claim with your secret. Send it when you have what you were promised, over a channel you trust. Anyone who sees the claim transaction can read it.</p>}
        <Button size="sm" variant="secondary" onClick={() => { setLocked(null); setSecret(null); setSaved(false); setAmount(""); tx.reset(); onDone(); }}>Done</Button>
      </div>
    );
  return (
    <form
      className="grid gap-6"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!ready || !t || !hashlock) return;
        const done = await tx.run({
          label: "Lock tokens", contract: "HashlockEscrow", functionName: "lock",
          args: [t.address, value, to.trim(), hashlock, BigInt(now! + Number(hoursLeft) * 3600)], approve: { spender: "HashlockEscrow", amount: value, token: t.address },
        });
        if (!done) return;
        const logs = parseEventLogs({ abi: getContracts()!.HashlockEscrow.abi as Abi, logs: done.receipt.logs, eventName: "Locked" }) as unknown as { args: { id: Hex } }[];
        setLocked(logs[0]?.args.id ?? (done.result as Hex));
      }}
    >
      <fieldset className="grid gap-3">
        <legend className="mb-3 font-bold">1. The secret</legend>
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <label className="flex min-h-8 items-center gap-2"><input type="radio" name="mode" className="accent-accent" checked={mode === "make"} onChange={() => setMode("make")} />I make the secret</label>
          <label className="flex min-h-8 items-center gap-2"><input type="radio" name="mode" className="accent-accent" checked={mode === "given"} onChange={() => setMode("given")} />The other side gave me a hash</label>
        </div>
        {mode === "given" ? (
          <Field label="Hash of their secret" hint="SHA-256 of 32 bytes" error={given && !hashlock ? "Enter 0x followed by 64 hex characters." : undefined}><Input value={given} onChange={(e) => setGiven(e.target.value)} placeholder="0x…" /></Field>
        ) : !secret ? (
          <div><Button size="sm" variant="secondary" onClick={() => setSecret(bytesToHex(crypto.getRandomValues(new Uint8Array(32))))}>Make a secret in this browser</Button></div>
        ) : (
          <div className="grid gap-3 border border-accent p-4 text-sm">
            <p className="font-bold">Save this now. It is not stored anywhere and cannot be shown again.</p>
            <p className="break-all" data-testid="preimage">{secret}</p>
            <div className="flex flex-wrap items-center gap-4">
              <Copyable value={secret} display={<span className="sr-only">Secret</span>} label="secret" />
              <a className="text-xs text-muted underline underline-offset-4 hover:text-accent" download="deal-secret.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(`Secret: ${secret}\nHash: ${hashlockOf(secret)}\n`)}`}>Download as a file</a>
            </div>
            <label className="flex items-start gap-3"><input type="checkbox" className="mt-1 size-4 accent-accent" checked={saved} onChange={(e) => setSaved(e.target.checked)} /><span>I have saved the secret</span></label>
            <p className="text-xs break-all text-muted">Its hash goes on-chain: {hashlockOf(secret)}</p>
          </div>
        )}
      </fieldset>
      <fieldset className="grid gap-4">
        <legend className="mb-3 font-bold">2. The terms</legend>
        <Field label="Receiver" error={to && !toOk ? "Enter a full 0x address." : undefined}><Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" /></Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Token"><Select value={token} onChange={(e) => setToken(e.target.value)}>{tokens.map((x) => <option key={x.address} value={x.address}>{x.symbol}</option>)}</Select></Field>
          <Field label="Refund opens after" hint="The receiver must claim before this"><Select value={hoursLeft} onChange={(e) => setHours(e.target.value)}>{hours.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        </div>
        <AmountField label="Amount" value={amount} onChange={setAmount} decimals={t?.decimals ?? 18} symbol={t?.symbol ?? ""} max={balance.data} />
      </fieldset>
      <div className="grid justify-items-start gap-3">
        <Button type="submit" busy={tx.busy} disabled={!ready}>Lock tokens</Button>
        {mode === "make" && secret && !saved && <p className="text-xs text-muted">Confirm that you saved the secret first.</p>}
      </div>
      <TxStatus tx={tx} />
    </form>
  );
}

function ClaimModal({ deal, onClose, tokens }: { deal: DealItem | null; onClose: () => void; tokens: Token[] }) {
  const tx = useTx();
  const [secret, setSecret] = useState("");
  const s = secret.trim();
  const match = deal && isHash(s) && verifyPreimage(deal.hashlock, s);
  return (
    <Modal open={!!deal} onClose={() => { setSecret(""); tx.reset(); onClose(); }} title="Claim with the secret">
      {deal && (
        <form className="grid gap-4 text-sm" onSubmit={async (e) => { e.preventDefault(); if (match && (await tx.run({ label: "Claim deal", contract: "HashlockEscrow", functionName: "claim", args: [deal.id, s] }))) { setSecret(""); onClose(); } }}>
          <p>You receive {show(tokens, deal.token, deal.amount)}. Claiming publishes the secret on-chain for everyone to read.</p>
          <Field label="Secret" error={s && !isHash(s) ? "A secret is 0x followed by 64 hex characters." : s && !match ? "This secret does not match the deal's hash." : undefined}><Input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="0x…" /></Field>
          <div><Button type="submit" disabled={!match} busy={tx.busy}>Claim</Button></div>
          <TxStatus tx={tx} />
        </form>
      )}
    </Modal>
  );
}

function DealList() {
  const w = useWallet();
  const tokens = useTokens();
  const now = useChainNow();
  const refund = useTx();
  const [mine, setMine] = useState(true);
  const [claiming, setClaiming] = useState<DealItem | null>(null);
  const only = mine && !!w.address;
  const q = usePages<DealItem>(only ? `/v1/deals?account=${w.address}` : "/v1/deals", { refetchInterval: 5_000 });
  return (
    <Panel title="Deals" flush actions={w.address && <label className="flex items-center gap-2 text-xs"><input type="checkbox" className="accent-accent" checked={mine} onChange={(e) => setMine(e.target.checked)} />Only mine</label>}>
      {refund.state.phase !== "idle" && <div className="p-4"><TxStatus tx={refund} /></div>}
      <Load q={q}>
        {(items) => {
          if (!items.length) return <EmptyState title={only ? "You have no deals" : "No deals yet"}>Lock tokens on this page, or agree on a deal in the <TextLink href="/market">agent market</TextLink> first.</EmptyState>;
          return (
            <Table caption="Hash-locked deals" head={<><Th>Deal</Th><Th num>Amount</Th><Th>From, to</Th><Th>State</Th><Th>Refund opens</Th><Th><span className="sr-only">Action</span></Th></>}>
              {items.map((d) => {
                const over = now !== null && now >= d.timeout;
                return (
                  <tr key={d.id}>
                    <Td><HashLink hash={d.id} label="deal id" /></Td><Td num>{show(tokens, d.token, d.amount)}</Td>
                    <Td><span className="grid gap-1"><AddressLink address={d.sender} copy={false} /><AddressLink address={d.recipient} copy={false} /></span></Td>
                    <Td>{d.state === "claimed" ? <Chip tone="ok">Claimed</Chip> : d.state === "refunded" ? <Chip tone="muted">Refunded</Chip> : over ? <Chip tone="danger">Expired</Chip> : <Chip tone="accent">Locked</Chip>}</Td>
                    <Td><TimeLeft to={d.timeout} done="now" /></Td>
                    <Td className="text-right">
                      {d.state === "locked" && !over && same(d.recipient, w.address) && <Button size="sm" onClick={() => setClaiming(d)}>Claim</Button>}
                      {d.state === "locked" && over && w.isConnected && <Button size="sm" variant="secondary" busy={refund.busy} onClick={() => void refund.run({ label: "Refund deal", contract: "HashlockEscrow", functionName: "refund", args: [d.id] })}>Refund to sender</Button>}
                      {d.preimage && <HashLink hash={d.preimage} label="published secret" />}
                    </Td>
                  </tr>
                );
              })}
            </Table>
          );
        }}
      </Load>
      <LoadMore q={q} />
      <ClaimModal deal={claiming} onClose={() => setClaiming(null)} tokens={tokens} />
    </Panel>
  );
}

export function DealsPage(terms: DealTerms) {
  const [key, setKey] = useState(0);
  return (
    <>
      <PageHeader title="Hash-locked deals" badges={<AuditReport />} description="Lock tokens for one receiver. They claim with a secret before the deadline. After it, the tokens go back to you." />
      <div className="mb-6 border border-danger p-4 text-sm"><p className="font-bold">A lock here says nothing about another chain</p><p className="mt-1 text-muted">If the other half of the deal is on a different chain, this lock does not make the two settle together. Their deadline must end well before yours, and either side can still fail to act in time.</p></div>
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Panel title="New deal"><RequireWallet reason="Connect a wallet to lock tokens."><NewDeal key={key} terms={terms} onDone={() => setKey(key + 1)} /></RequireWallet></Panel>
        <DealList />
      </div>
    </>
  );
}
