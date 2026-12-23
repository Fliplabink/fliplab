"use client";
import { useState } from "react";
import type { Hex } from "viem";
import { Button, ErrorState, Field, Input, Panel, Skeleton, TxLink } from "@/components/ui";
import { brand } from "@/config/brand";
import { ApiError, apiGet, faucetUrl, useApi } from "@/lib/api";
import { chain } from "@/lib/chain";
import { topUpLocalEth } from "@/lib/connectors/demo-wallet";
import { formatAmount, formatDuration, formatUnix } from "@/lib/format";
import { ConnectButton, useWallet } from "@/lib/wallet";

type Info = { chainId: number; amount: string; cooldown: number };
type Grant = { txHash: Hex; status: "confirmed" | "pending"; amount: string; nextAvailableAt: number };

export function FaucetPanel() {
  const w = useWallet();
  const info = useApi<Info>("/v1/faucet", { base: faucetUrl, refetchInterval: false });
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grant, setGrant] = useState<Grant | null>(null);
  const [eth, setEth] = useState<boolean | null>(null);
  const address = (typed ?? w.address ?? "").trim();
  const ask = async () => {
    setError(null);
    setGrant(null);
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return setError("Enter an address: 0x and 40 more characters.");
    setBusy(true);
    try {
      setEth(await topUpLocalEth(address));
      setGrant(await apiGet<Grant>("/v1/faucet", { base: faucetUrl, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address }), timeoutMs: 45_000 }));
      void w.refresh();
    } catch (e) {
      const again = e instanceof ApiError && typeof e.detail.retryAt === "number" ? e.detail.retryAt : null;
      setError(again ? `This address or network already received test tokens. You can ask again ${formatUnix(again)}.` : e instanceof ApiError ? e.message : "The request failed. Try again.");
    } finally {
      setBusy(false);
    }
  };
  if (info.isPending) return <Panel className="max-w-2xl" flush><Skeleton /></Panel>;
  if (info.error) return <Panel className="max-w-2xl" flush><ErrorState title="The faucet did not answer" error={info.error} onRetry={() => void info.refetch()} /></Panel>;
  if (info.data.chainId !== chain.id) return <Panel className="max-w-2xl" flush><ErrorState title="The faucet serves another network" /></Panel>;
  return (
    <Panel className="max-w-2xl">
      <form className="grid gap-5" onSubmit={(e) => { e.preventDefault(); void ask(); }}>
        <Field label="Address" error={error} hint={`One request sends ${formatAmount(info.data.amount, { symbol: brand.token.ticker })}. You can ask again after ${formatDuration(info.data.cooldown)}.`}>
          <Input value={typed ?? w.address ?? ""} onChange={(e) => setTyped(e.target.value)} placeholder="0x" />
        </Field>
        <div className="flex flex-wrap gap-3">
          <Button type="submit" busy={busy}>Get test tokens</Button>
          {!w.isConnected && <ConnectButton label="Use my wallet" />}
        </div>
      </form>
      <div role="status" aria-live="polite">
        {grant && (
          <div className="mt-5 grid gap-1 border-t border-line pt-5 text-sm">
            <p>{formatAmount(grant.amount, { symbol: brand.token.ticker })} {grant.status === "confirmed" ? "arrived." : "sent, not in a block yet."}{eth && " The address also has ETH for network costs."}</p>
            <p className="text-muted">Transaction <TxLink hash={grant.txHash} /></p>
            <p className="text-muted">Next request possible {formatUnix(grant.nextAvailableAt)}</p>
          </div>
        )}
      </div>
    </Panel>
  );
}
