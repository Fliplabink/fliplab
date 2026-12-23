"use client";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import type { Abi, Address, PublicClient } from "viem";
import { usePublicClient } from "wagmi";
import { tokensPerCoin } from "@infer/config";
import { bridgeAbis } from "@infer/protocol";
import { AddressLink, Button, ErrorState, LinkButton, NotOpen, PageHeader, Panel, Skeleton, Table, Td, Th, AuditReport } from "@/components/ui";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { AmountField, Facts, money } from "@/features/shared/bits";
import { gateAddress, homeChain as chain, tokenChain, vaultAddress } from "@/lib/chain";
import { formatDuration, formatUnix, parseAmount } from "@/lib/format";
import { tokenAddress } from "@/lib/token";
import { TxStatus, useTx } from "@/lib/tx";
import { ConnectButton, useWallet } from "@/lib/wallet";

const c = copy.bridge;
const vaultAbi = bridgeAbis.SwapVault;
const gateAbi = bridgeAbis.NativeGate;
/** The transfers a wallet made are searched among this many of the newest ones. */
const RECENT = 400n;
const PAGE = 200n;

/** The contracts count in coins. Whatever leaves or enters a wallet on the token's chain is ten times as many tokens. */
const tokens = (coins: bigint) => coins * tokensPerCoin;

type Way = "in" | "out";
type Mine = { way: Way; id: bigint; to: Address; amount: bigint; state: "arrived" | "moving" | "swap" | "refunded" };

const vault = { address: vaultAddress!, abi: vaultAbi } as const;
const gate = { address: gateAddress!, abi: gateAbi } as const;

async function readVault(client: PublicClient) {
  const get = <N extends "opened" | "openableAt" | "openBy" | "totalLocked" | "minAmount" | "dailyLimit" | "sentCount" | "genesisCount" | "pausedUntil">(functionName: N) => client.readContract({ ...vault, functionName });
  const [opened, openableAt, openBy, totalLocked, minAmount, dailyLimit, sentCount, genesisCount, pausedUntil] = await Promise.all([
    get("opened"), get("openableAt"), get("openBy"), get("totalLocked"), get("minAmount"), get("dailyLimit"), get("sentCount"), get("genesisCount"), get("pausedUntil"),
  ]);
  return { opened: opened as boolean, openableAt: Number(openableAt), openBy: Number(openBy), totalLocked: totalLocked as bigint, minAmount: minAmount as bigint, dailyLimit: dailyLimit as bigint, sentCount: sentCount as bigint, genesisCount: genesisCount as bigint, pausedUntil: Number(pausedUntil) };
}

/** Pages through the newest transfers of one end. */
async function newest<T>(count: bigint, read: (start: bigint, size: bigint) => Promise<readonly T[]>): Promise<[bigint, T][]> {
  const first = count > RECENT ? count - RECENT : 0n;
  const starts: bigint[] = [];
  for (let s = first; s < count; s += PAGE) starts.push(s);
  const pages = await Promise.all(starts.map((s) => read(s, PAGE)));
  return pages.flatMap((rows, i) => rows.map((r, k) => [starts[i]! + BigInt(k), r] as [bigint, T]));
}

async function readMine(user: Address, away: PublicClient, home: PublicClient | null): Promise<Mine[]> {
  const same = (a: string) => a.toLowerCase() === user.toLowerCase();
  const { opened, sentCount, genesisCount } = await readVault(away);
  const locks = (await newest(sentCount, (s, n) => away.readContract({ ...vault, functionName: "locks", args: [s, n] }))).filter(([, l]) => same(l.from) || same(l.to));
  const list: Mine[] = await Promise.all(locks.map(async ([id, l]): Promise<Mine> => {
    const base = { way: "in" as const, id, to: l.to, amount: l.amount };
    if (l.refunded) return { ...base, state: "refunded" };
    if (!opened || id < genesisCount) return { ...base, state: "swap" };
    const paid = home && (await home.readContract({ ...gate, functionName: "released", args: [id] }));
    return { ...base, state: paid ? "arrived" : "moving" };
  }));
  if (!home) return list.reverse();
  const exits = (await newest(await home.readContract({ ...gate, functionName: "sentCount" }), (s, n) => home.readContract({ ...gate, functionName: "exits", args: [s, n] }))).filter(([, x]) => same(x.from) || same(x.to));
  const back = await Promise.all(exits.map(async ([id, x]): Promise<Mine> => ({ way: "out", id, to: x.to, amount: x.amount, state: (await away.readContract({ ...vault, functionName: "released", args: [id] })) ? "arrived" : "moving" })));
  return [...back.reverse(), ...list.reverse()];
}

function Closed({ title, children }: { title: string; children: ReactNode }) {
  return <div className="border border-dashed border-line-strong p-6"><p className="font-bold">{title}</p><p className="mt-2 text-sm text-muted">{children}</p></div>;
}

type Vault = Awaited<ReturnType<typeof readVault>>;

/** One direction of the bridge, or a lock before our chain has started. */
function Send({ way, v }: { way: Way; v: Vault }) {
  const from = way === "in" ? tokenChain : chain;
  const w = useWallet(from);
  const tx = useTx(from);
  const [text, setText] = useState("");
  const amount = parseAmount(text);
  const ready = w.isConnected && !w.wrongNetwork;
  const limit = v.opened ? v.dailyLimit : null;
  const typed = (coins: bigint) => (way === "in" ? tokens(coins) : coins);
  const uneven = way === "in" && !!amount && amount % tokensPerCoin !== 0n;
  const problem = !amount ? null : uneven ? "The last decimal place has to be a zero, because ten tokens are one coin." : amount < typed(v.minAmount) ? `The smallest amount is ${money(typed(v.minAmount))}.` : limit !== null && amount > typed(limit) ? `One transfer can move at most ${money(typed(limit))}.` : null;
  const arrives = !amount || problem ? null : way === "in" ? amount / tokensPerCoin : tokens(amount);
  const tooMuch = !!amount && w.tokenBalance !== undefined && amount > w.tokenBalance;
  async function submit() {
    if (!amount || !w.address || !tokenAddress) return;
    const done = await tx.run(way === "in"
      ? { label: v.opened ? `Move to ${chain.name}` : "Lock for the swap", contract: { address: vault.address, abi: vaultAbi as unknown as Abi }, functionName: "lock", args: [w.address, amount], approve: { spender: vault.address, token: tokenAddress, amount } }
      : { label: `Move to ${tokenChain.name}`, contract: { address: gate.address, abi: gateAbi as unknown as Abi }, functionName: "exit", args: [w.address], value: amount });
    if (done) setText("");
  }
  return (
    <form className="grid gap-5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <AmountField label="Amount" value={text} onChange={setText} max={ready ? w.tokenBalance : undefined} hint={v.opened ? c.same : c.sameSwap} />
      {arrives !== null && <p role="status" className="text-sm">You receive <strong className="tnum">{money(arrives)}</strong> on {way === "in" ? chain.name : tokenChain.name}.</p>}
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      {ready
        ? <div><Button type="submit" busy={tx.busy} disabled={!amount || !!problem || tooMuch}>{!v.opened ? "Lock" : `Move to ${way === "in" ? chain.name : tokenChain.name}`}</Button></div>
        : <div><ConnectButton on={from} /></div>}
      <TxStatus tx={tx} />
    </form>
  );
}

const stateText: Record<Mine["state"], string> = { arrived: "Arrived", moving: "On its way", swap: "Counts for the first block", refunded: "Taken back" };

function Transfers({ v, live }: { v: Vault; live: boolean }) {
  const w = useWallet(tokenChain);
  const away = usePublicClient({ chainId: tokenChain.id });
  const home = usePublicClient({ chainId: chain.id });
  const tx = useTx(tokenChain);
  const q = useQuery({
    queryKey: ["bridge-mine", w.address, live],
    queryFn: () => readMine(w.address!, away as PublicClient, live ? (home as PublicClient) : null),
    enabled: !!w.address && !!away,
    refetchInterval: 5_000,
  });
  if (!w.address) return null;
  return (
    <Panel flush title="Your transfers">
      {q.isPending ? <Skeleton /> : q.error ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : !q.data?.length ? <p className="p-5 text-sm text-muted">Nothing yet from or to this wallet.</p> : (
        <Table caption="Your transfers between the two networks" head={<><Th>To</Th><Th num>Amount</Th><Th>State</Th></>}>
          {q.data.map((m) => (
            <tr key={`${m.way}${m.id}`}>
              <Td>{m.way === "in" ? chain.name : tokenChain.name}</Td>
              <Td num>{m.way === "in" ? <>{money(tokens(m.amount))} → {money(m.amount)}</> : <>{money(m.amount)} → {money(tokens(m.amount))}</>}</Td>
              <Td>
                {stateText[m.state]}
                {m.state === "swap" && !v.opened && (w.wrongNetwork
                  ? <span className="ml-3"><ConnectButton size="sm" on={tokenChain} /></span>
                  : <Button size="sm" variant="secondary" className="ml-3" busy={tx.busy} onClick={() => void tx.run({ label: "Take back", contract: { address: vault.address, abi: vaultAbi as unknown as Abi }, functionName: "refund", args: [m.id] })}>Take back</Button>)}
              </Td>
            </tr>
          ))}
        </Table>
      )}
      {tx.state.phase !== "idle" && <div className="p-4"><TxStatus tx={tx} /></div>}
    </Panel>
  );
}

function Body() {
  const away = usePublicClient({ chainId: tokenChain.id });
  const [way, setWay] = useState<Way>("in");
  const q = useQuery({ queryKey: ["bridge-vault"], queryFn: () => readVault(away as PublicClient), enabled: !!vaultAddress && !!tokenAddress && !!away, refetchInterval: 10_000 });
  if (q.isPending) return <Skeleton lines={5} />;
  if (!q.data) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const v = q.data;
  const live = v.opened && !!gateAddress;
  const now = Math.floor(Date.now() / 1000);
  return (
    <div className="grid gap-6">
      <Panel title={v.opened ? "Move" : "Lock for the first block"}>
        {!v.opened && now >= v.openBy ? <Closed title={c.late.title}>{c.late.body}</Closed>
          : v.opened && !live ? <Closed title={c.starting.title}>{c.starting.body}</Closed>
            : (
              <div className="grid gap-5">
                {live && (
                  <div role="group" aria-label="Direction" className="grid grid-cols-2 rounded-full border border-line bg-bg p-1">
                    {(["in", "out"] as const).map((d) => (
                      <button key={d} type="button" aria-pressed={way === d} onClick={() => setWay(d)} className={`min-h-10 rounded-full px-3 text-sm font-bold ${way === d ? "bg-fg text-bg" : "hover:text-accent"}`}>
                        To {d === "in" ? chain.name : tokenChain.name}
                      </button>
                    ))}
                  </div>
                )}
                {v.pausedUntil > now && <p role="status" className="border border-danger p-4 text-sm">{c.paused} {formatUnix(v.pausedUntil)}.</p>}
                <Send key={way} way={live ? way : "in"} v={v} />
              </div>
            )}
      </Panel>
      <Transfers v={v} live={live} />
      <Panel title="The vault">
        <Facts rows={[
          ["Rate", "10 tokens = 1 coin, fixed"],
          ["Tokens locked now", money(tokens(v.totalLocked))],
          v.opened ? ["Most per day, in tokens", money(tokens(v.dailyLimit))] : ["Opens", v.openableAt ? (v.openableAt > now ? `In ${formatDuration(v.openableAt - now)} at the earliest. You can take your lock back until then.` : "Any moment. You can take your lock back until it does.") : "No date yet. You can take your lock back at any time."],
          !v.opened && ["If it has not opened by", `${formatUnix(v.openBy)}, it never can, and every lock can still be taken back.`],
          ["Contract", <AddressLink key="v" address={vaultAddress!} on={tokenChain} full />],
        ]} />
      </Panel>
    </div>
  );
}

export function BridgePage() {
  const ready = !!vaultAddress && !!tokenAddress;
  return (
    <>
      <PageHeader title={c.title} badges={<AuditReport />} description={ready && c.description} />
      {!ready ? <NotOpen title={c.notYet.title} actions={<LinkButton href={brand.links.paper} variant="secondary">{copy.whitepaper.title}</LinkButton>}>{c.notYet.body.map((p) => <p key={p}>{p}</p>)}</NotOpen> : (
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Body />
        <Panel title="Before you move anything">
          <div className="grid gap-4 text-sm">{c.notes.map((n) => <p key={n}>{n}</p>)}</div>
        </Panel>
      </div>
      )}
    </>
  );
}
