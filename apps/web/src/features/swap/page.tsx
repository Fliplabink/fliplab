"use client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { formatEther, type Abi, type Hex, type PublicClient } from "viem";
import { usePublicClient } from "wagmi";
import { AddressLink, Button, Field, NotOpen, PageHeader, Panel, Select, Skeleton, ErrorState, AuditReport } from "@/components/ui";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { AmountField } from "@/features/shared/bits";
import { tokenChain } from "@/lib/chain";
import { explainError } from "@/lib/errors";
import { formatAmount, formatBps, parseAmount } from "@/lib/format";
import { tokenAddress } from "@/lib/token";
import { TxStatus, useTx } from "@/lib/tx";
import { ConnectButton, useWallet } from "@/lib/wallet";
import { curveAbi, encodeV4Swap, findRoute, getQuote, minOut, permit2Abi, permitTypes, routerAbi, routerArgs, swapErrorAbis, venues, type Quote, type Route, type Side } from "./pons";

const c = copy.swap;
const ticker = brand.token.ticker;
/** Kept back from "Use all" so the wallet can still pay the network cost. */
const GAS_ROOM = 500_000_000_000_000n;
const HIGH_IMPACT = 1_000;
const slippages = [50, 100, 300, 500];
/** Quotes before a wallet is connected are asked for this address. The opening tax on a curve depends on the buyer. */
const NOBODY = "0x000000000000000000000000000000000000dEaD";

function useSettled<T>(value: T, ms: number) {
  const [settled, setSettled] = useState(value);
  useEffect(() => { const t = setTimeout(() => setSettled(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return settled;
}

function Trade({ route, client }: { route: Extract<Route, { kind: "curve" | "pool" }>; client: PublicClient }) {
  const w = useWallet(tokenChain);
  const tx = useTx(tokenChain);
  const [side, setSide] = useState<Side>("buy");
  const [text, setText] = useState("");
  const [slippage, setSlippage] = useState(100);
  const [accepted, setAccepted] = useState(false);
  const buying = side === "buy";
  const [inSym, outSym] = buying ? ["ETH", ticker] : [ticker, "ETH"];
  const ready = w.isConnected && !w.wrongNetwork;
  const max = !ready ? undefined : buying ? (w.coinBalance === undefined ? undefined : w.coinBalance > GAS_ROOM ? w.coinBalance - GAS_ROOM : 0n) : w.tokenBalance;
  const amount = parseAmount(text);
  const asked = useSettled(amount, 300);
  const user = w.address ?? NOBODY;
  const q = useQuery({
    queryKey: ["swap-quote", route.kind, side, asked?.toString(), user],
    queryFn: () => getQuote(client, route, side, asked!, user),
    enabled: !!asked,
    refetchInterval: 10_000,
    retry: 1,
  });
  const quote: Quote | undefined = amount && asked === amount && !q.isError ? q.data : undefined;
  const min = quote && minOut(quote, slippage);
  const high = !!quote && quote.impactBps >= HIGH_IMPACT;
  const tooMuch = !!amount && max !== undefined && amount > max;
  const change = (f: () => void) => { f(); setAccepted(false); if (!tx.busy) tx.reset(); };

  async function submit() {
    if (!quote || !min || !w.address || !w.walletClient) return;
    const { address, walletClient } = w;
    const label = `${buying ? "Buy" : "Sell"} ${ticker}`;
    const value = buying ? quote.amountIn : undefined;
    const done = await tx.run(
      route.kind === "curve"
        ? {
            label, value, errorAbis: swapErrorAbis,
            contract: { address: route.curve, abi: curveAbi as unknown as Abi },
            functionName: side,
            args: [quote.amountIn, min, address],
            ...(buying ? {} : { approve: { spender: route.curve, token: route.token, amount: quote.amountIn } }),
          }
        : {
            label, value, errorAbis: swapErrorAbis,
            contract: { address: venues.router, abi: routerAbi as unknown as Abi },
            functionName: "execute",
            ...(buying ? {} : { approve: { spender: venues.permit2, token: route.token, amount: quote.amountIn } }),
            args: async () => {
              const now = Math.floor(Date.now() / 1000);
              const deadline = BigInt(now + 1200);
              const swap = encodeV4Swap(route.key, side, quote.amountIn, min);
              if (buying) return routerArgs(swap, deadline);
              const [allowed, expires, nonce] = await client.readContract({ address: venues.permit2, abi: permit2Abi, functionName: "allowance", args: [address, route.token, venues.router] });
              if (allowed >= quote.amountIn && expires > now + 60) return routerArgs(swap, deadline);
              // Good for this amount and 20 minutes only.
              const message = { details: { token: route.token, amount: quote.amountIn, expiration: Number(deadline), nonce }, spender: venues.router, sigDeadline: deadline };
              const signature: Hex = await walletClient.signTypedData({
                account: address, domain: { name: "Permit2", chainId: tokenChain.id, verifyingContract: venues.permit2 }, types: permitTypes, primaryType: "PermitSingle", message,
              });
              return routerArgs(swap, deadline, { message, signature });
            },
          },
    );
    if (done) { setText(""); setAccepted(false); }
  }

  const rate = quote && Number(buying ? quote.spent : quote.out) / Number(buying ? quote.out : quote.spent);
  const rows: [string, string][] = quote && min !== undefined ? [
    ["Rate", rate ? `1 ETH = ${formatAmount(BigInt(Math.round(1e9 / rate)) * 1_000_000_000n, { maxFraction: 0, symbol: ticker })}` : "—"],
    ["You get at least", formatAmount(quote.spent === quote.amountIn ? min : (min * quote.spent) / quote.amountIn, { maxFraction: buying ? 2 : 8, symbol: outSym })],
    ["Price impact", quote.impactBps < 10 ? "under 0.1%" : formatBps(quote.impactBps)],
    ["Trading fee, included", formatBps(route.feeBps)],
    ...(quote.spent < quote.amountIn ? [["Refunded, the curve is nearly sold out", formatAmount(quote.amountIn - quote.spent, { maxFraction: 6, symbol: "ETH" })] as [string, string]] : []),
  ] : [];

  return (
    <form className="grid gap-5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div role="group" aria-label="Buy or sell" className="grid grid-cols-2 rounded-full border border-line bg-bg p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} type="button" aria-pressed={side === s} disabled={tx.busy} onClick={() => change(() => { setSide(s); setText(""); })}
            className={`min-h-10 rounded-full text-sm font-bold ${side === s ? "bg-fg text-bg" : "hover:text-accent"}`}>
            {s === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>
      <AmountField label="You pay" symbol={inSym} value={text} onChange={(v) => change(() => setText(v))} max={max} maxLabel={buying ? "Spendable" : "Balance"} />
      <div className="border border-line bg-bg p-4" aria-live="polite">
        <p className="text-xs text-muted">You get about</p>
        <p className="mt-1 text-2xl font-bold tnum break-words">
          {quote ? formatAmount(quote.out, { maxFraction: buying ? 2 : 8, symbol: outSym }) : amount && !q.isError ? "…" : `0 ${outSym}`}
        </p>
        {rows.length > 0 && (
          <dl className="mt-4 grid gap-2 text-sm">
            {rows.map(([k, v]) => <div key={k} className="flex flex-wrap justify-between gap-x-6"><dt className="text-muted">{k}</dt><dd className="tnum">{v}</dd></div>)}
          </dl>
        )}
      </div>
      {!!amount && q.isError && <p role="alert" className="text-sm text-danger">{c.noQuote} {explainError(q.error, swapErrorAbis)}</p>}
      <Field label="Slippage limit" hint={c.slippage}>
        <Select value={slippage} onChange={(e) => change(() => setSlippage(Number(e.target.value)))}>
          {slippages.map((s) => <option key={s} value={s}>{formatBps(s)}</option>)}
        </Select>
      </Field>
      {high && (
        <label className="flex items-start gap-3 border border-danger p-4 text-sm">
          <input type="checkbox" className="mt-1 size-4 accent-current" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
          <span>This trade moves the price a lot. You get {formatBps(quote.impactBps)} less than the current price. I want to do it anyway.</span>
        </label>
      )}
      {ready
        ? <Button type="submit" busy={tx.busy} disabled={!quote || !min || tooMuch || max === undefined || (high && !accepted)}>{buying ? "Buy" : "Sell"} {ticker}</Button>
        : <div><ConnectButton on={tokenChain} label="Connect wallet to trade" /></div>}
      {!buying && <p className="text-xs text-muted">{route.kind === "pool" ? c.sellPool : c.sellCurve}</p>}
      <TxStatus tx={tx} />
    </form>
  );
}

/** The token has an address, and its market is on the chain this page trades on. */
const live = tokenChain.id === venues.chainId && !!tokenAddress;

function Closed({ title, children }: { title: string; children: string }) {
  return <div className="border border-dashed border-line-strong p-6"><p className="font-bold">{title}</p><p className="mt-2 text-sm text-muted">{children}</p></div>;
}

function Market() {
  const client = usePublicClient({ chainId: tokenChain.id });
  const route = useQuery({
    queryKey: ["swap-route", tokenAddress],
    queryFn: () => findRoute(client as PublicClient, tokenAddress!),
    enabled: !!client,
    refetchInterval: 20_000,
  });
  if (route.isPending) return <Skeleton lines={5} />;
  if (!route.data) return <ErrorState error={route.error} onRetry={() => void route.refetch()} />;
  const r = route.data;
  if (r.kind === "moving") return <Closed title={c.moving.title}>{c.moving.body}</Closed>;
  if (r.kind === "none") return <Closed title={c.elsewhere.title}>{c.elsewhere.body}</Closed>;
  return <Trade key={r.kind} route={r} client={client as PublicClient} />;
}

export function SwapPage() {
  return (
    <>
      <PageHeader title={`Buy or sell ${ticker}`} badges={<AuditReport />} description={live && c.description} />
      {!live ? <NotOpen title={c.notYet.title} solid="coin"><p>{c.notYet.body}</p></NotOpen> : (
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Panel title="Swap"><Market /></Panel>
        <Panel title="Before you trade">
          <div className="grid gap-4 text-sm">
            <div><p className="text-muted">Token contract</p><AddressLink address={tokenAddress!} on={tokenChain} full /></div>
            {c.notes.map((n) => <p key={n}>{n}</p>)}
            <p className="text-muted">{`Use all leaves ${formatEther(GAS_ROOM)} ETH in the wallet for network costs.`}</p>
          </div>
        </Panel>
      </div>
      )}
    </>
  );
}
