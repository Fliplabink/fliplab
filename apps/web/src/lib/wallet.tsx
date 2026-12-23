"use client";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback, useState, type ReactNode } from "react";
import { erc20Abi, type Address, type Chain } from "viem";
import { useAccount, useBalance, useConnect, useDisconnect, usePublicClient, useReadContract, useSwitchChain, useWalletClient, type Connector } from "wagmi";
import { brand } from "@/config/brand";
import { Button } from "@/components/ui/button";
import { AddressLink } from "@/components/ui/hash";
import { Modal } from "@/components/ui/modal";
import { chain, coin, isOwnChain, isTestnet, tokenChain } from "./chain";
import { env } from "./env";
import { explainError } from "./errors";
import { formatAmount } from "./format";
import { tokenAddress } from "./token";

/** Kept back when the coin itself is spent, so that the wallet can still pay network costs. */
const COIN_ROOM = 50_000_000_000_000_000n;

/**
 * One view of the connected wallet on one chain. Balances are undefined until read. `tokenBalance` is what can be spent;
 * on our own chain that is the coin less a little for network costs.
 */
export function useWallet(on: Chain = chain) {
  const account = useAccount();
  const publicClient = usePublicClient({ chainId: on.id });
  const { data: walletClient } = useWalletClient();
  const { switchChainAsync, isPending: switching } = useSwitchChain();
  const { disconnect } = useDisconnect();
  const queryClient = useQueryClient();
  const address = account.address as Address | undefined;
  const eth = useBalance({ address, chainId: on.id, query: { enabled: !!address, refetchInterval: 15_000 } });
  const inCoin = isOwnChain && on.id === chain.id;
  const token = useReadContract({
    address: (on.id === tokenChain.id && tokenAddress) || undefined,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: on.id,
    query: { enabled: !!address && !!tokenAddress && !inCoin && on.id === tokenChain.id, refetchInterval: 15_000 },
  });
  return {
    address,
    isConnected: account.status === "connected",
    status: account.status,
    connectorId: account.connector?.id,
    isDemoWallet: env.demo && account.connector?.id === "demoWallet",
    chainId: account.chainId,
    wrongNetwork: account.status === "connected" && account.chainId !== on.id,
    switching,
    switchNetwork: () => switchChainAsync({ chainId: on.id }),
    disconnect: () => disconnect(),
    publicClient,
    walletClient,
    coinBalance: eth.data?.value,
    tokenBalance: !inCoin ? token.data : eth.data && (eth.data.value > COIN_ROOM ? eth.data.value - COIN_ROOM : 0n),
    /** All of it, for display. */
    fullBalance: inCoin ? eth.data?.value : token.data,
    /** Re-reads balances, contract state and service data after something changed. */
    refresh: useCallback(() => queryClient.invalidateQueries(), [queryClient]),
  };
}

const byName = (list: readonly Connector[]) => {
  const announced = list.filter((c) => c.type === "injected" && c.id !== "injected");
  return announced.length ? list.filter((c) => c.id !== "injected") : list;
};
const hasInjected = () => typeof window !== "undefined" && "ethereum" in window;

function ConnectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { connectors, connectAsync, isPending, variables } = useConnect();
  const [error, setError] = useState<string | null>(null);
  const list = byName(connectors);
  return (
    <Modal open={open} onClose={onClose} title="Connect a wallet">
      <p className="mb-4 text-sm text-muted">Connecting shows this site your address. It cannot move tokens until you approve a transaction.</p>
      <ul className="grid gap-2">
        {list.map((c) => {
          const missing = c.id === "injected" && !hasInjected();
          return (
            <li key={c.uid}>
              <button
                type="button"
                disabled={missing || isPending}
                onClick={async () => {
                  setError(null);
                  try {
                    await connectAsync({ connector: c, chainId: chain.id });
                    onClose();
                  } catch (e) {
                    setError(explainError(e));
                  }
                }}
                className="flex w-full items-baseline justify-between gap-4 border border-line-strong px-4 py-3 text-left hover:border-accent disabled:border-line disabled:text-muted"
              >
                <span className="font-bold">{c.id === "injected" ? "Browser wallet" : c.name}</span>
                <span className="text-xs text-muted">
                  {isPending && (variables?.connector as Connector | undefined)?.uid === c.uid ? "Waiting for wallet" : missing ? "No extension found" : env.demo && c.id === "demoWallet" ? "Key kept in this browser, demo chain only" : ""}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="mt-4 text-sm text-danger">{error}</p>}
    </Modal>
  );
}

export function ConnectButton({ size = "md", label = "Connect wallet", on = chain, quiet }: { size?: "sm" | "md"; label?: string; on?: Chain; quiet?: boolean }) {
  const w = useWallet(on);
  const [open, setOpen] = useState(false);
  if (!w.isConnected || !w.address)
    return (
      <>
        <Button size={size} variant={quiet ? "secondary" : "primary"} onClick={() => setOpen(true)} disabled={w.status === "connecting" || w.status === "reconnecting"}>
          {label}
        </Button>
        <ConnectDialog open={open} onClose={() => setOpen(false)} />
      </>
    );
  if (w.wrongNetwork)
    return (
      <Button size={size} variant="danger" disabled={w.switching} onClick={() => void w.switchNetwork().catch(() => {})}>
        Switch to {on.name}
      </Button>
    );
  return (
    <>
      <Button size={size} variant="secondary" onClick={() => setOpen(true)}>
        <span className="sr-only">Wallet </span>
        <span className="mr-3 hidden sm:inline">{w.fullBalance === undefined ? "—" : formatAmount(w.fullBalance, { maxFraction: 2, symbol: brand.token.ticker })}</span>
        <span className="font-normal">{w.address.slice(0, 6)}…{w.address.slice(-4)}</span>
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Wallet">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
          <dt className="text-muted">Address</dt>
          <dd><AddressLink address={w.address} /></dd>
          <dt className="text-muted">{brand.token.ticker}</dt>
          <dd>{formatAmount(w.fullBalance)}</dd>
          {!isOwnChain && <><dt className="text-muted">{coin} for gas</dt><dd>{formatAmount(w.coinBalance, { maxFraction: 6 })}</dd></>}
          <dt className="text-muted">Network</dt>
          <dd>{chain.name}</dd>
        </dl>
        <div className="mt-6">
          <Button variant="secondary" onClick={() => { w.disconnect(); setOpen(false); }}>Disconnect</Button>
        </div>
      </Modal>
    </>
  );
}

/** Shows children only with a wallet on the right network; otherwise says what is missing. MarketGate keeps pages away while there are no contracts. */
export function RequireWallet({ children, reason = "Connect a wallet to continue." }: { children: ReactNode; reason?: string }) {
  const w = useWallet();
  if (!w.isConnected)
    return (
      <div className="grid justify-items-start gap-4 border border-dashed border-line-strong p-6">
        <p>{reason}</p>
        <ConnectButton />
      </div>
    );
  if (w.wrongNetwork)
    return (
      <div className="grid justify-items-start gap-4 border border-danger p-6">
        <p>Your wallet is on another network. This page works on {chain.name}. If your wallet does not know it yet, it asks to add it.</p>
        <ConnectButton />
      </div>
    );
  return (
    <>
      {isTestnet && w.tokenBalance === 0n && (
        <p className="mb-6 border border-accent px-4 py-3 text-sm">
          This wallet has no {brand.token.ticker}. <Link href="/faucet" className="text-accent underline underline-offset-4">Get test tokens</Link>
        </p>
      )}
      {children}
    </>
  );
}
