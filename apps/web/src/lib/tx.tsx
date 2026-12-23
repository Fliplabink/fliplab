"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { erc20Abi, type Abi, type Address, type Chain, type Hex, type TransactionReceipt } from "viem";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import type { ContractName } from "@infer/config";
import { TxLink } from "@/components/ui/hash";
import { chain } from "./chain";
import { abis, getContracts } from "./deployment";
import { explainError } from "./errors";
import { formatAmount } from "./format";

export type TxPhase = "idle" | "checking" | "approve-sign" | "approve-pending" | "permit" | "sign" | "pending" | "confirmed" | "failed";
export type TxState = { phase: TxPhase; label: string; cost: bigint | null; approveHash: Hex | null; hash: Hex | null; error: string | null };
export type TxRequest = {
  /** Contract name, or an explicit address and ABI. */
  contract: ContractName | { address: Address; abi: Abi };
  functionName: string;
  /** A function is called after the approval is mined. Use it for arguments that need a wallet signature. */
  args?: readonly unknown[] | (() => Promise<readonly unknown[]>);
  /** Helps explain errors from contracts outside this project. */
  errorAbis?: readonly Abi[];
  value?: bigint;
  /** Sets the ERC-20 allowance first when it is too low. `token` defaults to the product token. */
  approve?: { spender: ContractName | Address; amount: bigint; token?: Address };
  /** Short verb phrase for the status line, e.g. "Open channel". */
  label?: string;
};
export type TxResult = { hash: Hex; receipt: TransactionReceipt; /** Return value seen in the simulation, e.g. a new id. */ result: unknown };

const idle: TxState = { phase: "idle", label: "", cost: null, approveHash: null, hash: null, error: null };
const allAbis = Object.values(abis) as unknown as Abi[];

/** `on` is the chain the transactions go to: the marketplace's unless said otherwise. */
export function useTx(on: Chain = chain) {
  const [state, setState] = useState<TxState>(idle);
  const busyRef = useRef(false);
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: on.id });
  const { data: wallet } = useWalletClient();
  const queryClient = useQueryClient();

  const run = useCallback(
    async (req: TxRequest): Promise<TxResult | null> => {
      if (busyRef.current) return null;
      busyRef.current = true;
      const label = req.label ?? "Transaction";
      const set = (patch: Partial<TxState>) => setState((s) => ({ ...s, ...patch }));
      setState({ ...idle, phase: "checking", label });
      try {
        const contracts = getContracts();
        if (!address || !wallet || !publicClient) throw new Error("Connect a wallet first.");
        if ((await wallet.getChainId()) !== on.id) throw new Error(`Switch your wallet to ${on.name} first.`);
        const resolve = (name: ContractName) => {
          const c = contracts?.[name];
          if (!c) throw new Error("Contracts are not deployed on this network yet.");
          return c as { address: Address; abi: Abi };
        };
        const target = typeof req.contract === "string" ? resolve(req.contract) : req.contract;
        const gasPrice = await publicClient.getGasPrice();
        const send = async (call: { address: Address; abi: Abi; functionName: string; args: readonly unknown[]; value?: bigint }, sign: TxPhase, pending: TxPhase, key: "hash" | "approveHash") => {
          const { result } = await publicClient.simulateContract({ ...call, account: address } as never);
          const gas = await publicClient.estimateContractGas({ ...call, account: address } as never);
          const limit = (gas * 125n) / 100n;
          set({ phase: sign, cost: gas * gasPrice });
          const hash = await wallet.writeContract({ ...call, account: wallet.account, chain: on, gas: limit } as never);
          set({ phase: pending, [key]: hash });
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          if (receipt.status !== "success") throw new Error("The transaction was included but reverted. Nothing changed except the network cost.");
          return { hash, receipt, result: result as unknown };
        };
        if (req.approve && req.approve.amount > 0n) {
          const spender = req.approve.spender.startsWith("0x") ? (req.approve.spender as Address) : resolve(req.approve.spender as ContractName).address;
          const token = req.approve.token ?? resolve("InferenceToken").address;
          const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [address, spender] });
          if (allowance < req.approve.amount) {
            await send({ address: token, abi: erc20Abi as unknown as Abi, functionName: "approve", args: [spender, req.approve.amount] }, "approve-sign", "approve-pending", "approveHash");
            set({ phase: "checking" });
          }
        }
        if (typeof req.args === "function") set({ phase: "permit" });
        const args = typeof req.args === "function" ? await req.args() : (req.args ?? []);
        const done = await send(
          { address: target.address, abi: target.abi, functionName: req.functionName, args, ...(req.value !== undefined ? { value: req.value } : {}) },
          "sign", "pending", "hash",
        );
        set({ phase: "confirmed", cost: done.receipt.gasUsed * done.receipt.effectiveGasPrice });
        void queryClient.invalidateQueries();
        return done;
      } catch (e) {
        set({ phase: "failed", error: explainError(e, [...allAbis, ...(req.errorAbis ?? [])]) });
        return null;
      } finally {
        busyRef.current = false;
      }
    },
    [address, on, publicClient, queryClient, wallet],
  );
  const reset = useCallback(() => setState(idle), []);
  return { run, reset, state, on, busy: !["idle", "confirmed", "failed"].includes(state.phase) };
}
export type Tx = ReturnType<typeof useTx>;

const text: Record<TxPhase, (s: TxState) => string> = {
  idle: () => "",
  checking: (s) => `${s.label}: checking that it will go through`,
  "approve-sign": (s) => `${s.label}, step 1 of 2: allow the contract to take the tokens. Confirm in your wallet`,
  "approve-pending": (s) => `${s.label}, step 1 of 2: allowance sent, waiting for the chain`,
  permit: (s) => `${s.label}: preparing. If your wallet asks for a signature, it costs nothing`,
  sign: (s) => `${s.label}: confirm in your wallet`,
  pending: (s) => `${s.label}: sent, waiting for the chain`,
  confirmed: (s) => `${s.label}: confirmed`,
  failed: (s) => `${s.label}: not done`,
};
const block: Record<TxPhase, string> = {
  idle: "", checking: "bg-muted animate-block", "approve-sign": "bg-accent animate-block", "approve-pending": "bg-accent animate-block",
  permit: "bg-accent animate-block", sign: "bg-accent animate-block", pending: "bg-accent animate-block", confirmed: "bg-ok", failed: "bg-danger",
};

/** Live status of a `useTx()` call. Renders nothing while idle. */
export function TxStatus({ tx, className = "" }: { tx: Pick<Tx, "state"> & { on?: Chain }; className?: string }) {
  const s = tx.state;
  const on = tx.on ?? chain;
  return (
    <div role="status" aria-live="polite" className={s.phase === "idle" ? "sr-only" : `border border-line-strong p-4 text-sm ${className}`}>
      {s.phase !== "idle" && (
        <>
          <p className="flex items-baseline gap-3">
            <span aria-hidden className={`inline-block size-2.5 shrink-0 ${block[s.phase]}`} />
            <span>{text[s.phase](s)}</span>
          </p>
          {s.error && <p className="mt-2 text-danger">{s.error}</p>}
          <dl className="mt-2 grid gap-1 text-xs text-muted">
            {s.cost !== null && (
              <div className="flex flex-wrap gap-x-2">
                <dt>{s.phase === "confirmed" ? "Network cost paid" : "Estimated network cost"}</dt>
                <dd className="tnum text-fg">{formatAmount(s.cost, { maxFraction: 9, symbol: on.nativeCurrency.symbol })}</dd>
              </div>
            )}
            {s.approveHash && <div className="flex flex-wrap gap-x-2"><dt>Allowance</dt><dd><TxLink hash={s.approveHash} on={on} /></dd></div>}
            {s.hash && <div className="flex flex-wrap gap-x-2"><dt>Transaction</dt><dd><TxLink hash={s.hash} on={on} /></dd></div>}
          </dl>
        </>
      )}
    </div>
  );
}
