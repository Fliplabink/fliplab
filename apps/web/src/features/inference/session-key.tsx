"use client";
import { useState } from "react";
import { useBalance } from "wagmi";
import type { Hex } from "@infer/protocol";
import { AddressLink, Button, Panel, TxLink } from "@/components/ui";
import { chain, coin } from "@/lib/chain";
import { explainError } from "@/lib/errors";
import { formatAmount, parseAmount } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { AmountField, Facts, money, TimeLeft } from "@/features/shared/bits";
import { useChainNow, useRead } from "@/features/shared/chain";
import { createSessionKey, forgetSessionKey, type Identity } from "./identity";
import type { CatalogModel, Offer } from "./catalog";

type Limits = readonly [{ totalBudget: bigint; perChannelCap: bigint; perDayCap: bigint; expiry: bigint }, bigint, bigint];
/** Gas set aside for opening, topping up and closing a few channels, at the current gas price. */
const GAS_UNITS = 4_000_000n;

export function useKeyState(id: Identity | null) {
  const args = id?.owner ? [id.owner, id.address] : null;
  const limits = useRead<Limits>("SpendVault", "limitsOf", args, { refetchInterval: 5_000 });
  const active = useRead<boolean>("SpendVault", "isDelegateActive", args, { refetchInterval: 5_000 });
  const remaining = useRead<bigint>("SpendVault", "remaining", args, { refetchInterval: 5_000 });
  const gas = useBalance({ address: id?.address, chainId: chain.id, query: { enabled: !!id, refetchInterval: 5_000 } });
  return { limits: limits.data, active: !!active.data, remaining: remaining.data, gas: gas.data?.value, expiry: limits.data ? Number(limits.data[0].expiry) : 0 };
}

const Step = ({ n, done, title, children }: { n: number; done: boolean; title: string; children: React.ReactNode }) => (
  <li className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-3">
    <span aria-hidden className={`grid size-7 place-items-center border text-xs ${done ? "border-ok text-ok" : "border-line-strong"}`}>{n}</span>
    <div className="grid gap-3"><p className="pt-1 font-bold">{title}{done && <span className="ml-2 font-normal text-ok">Done</span>}</p>{!done && children}</div>
  </li>
);

/** Sets up, shows and ends the limited key. The wallet stays in charge: it sets the limits and can revoke them. */
export function SessionKeyPanel({ id, onChange, model, offer }: { id: Identity | null; onChange: () => void; model: CatalogModel | null; offer: Offer | null }) {
  const w = useWallet();
  const owner = w.address!;
  const tx = useTx();
  const now = useChainNow();
  const s = useKeyState(id);
  const [budget, setBudget] = useState("");
  const [narrow, setNarrow] = useState(true);
  const [gas, setGas] = useState<{ busy: boolean; hash: Hex | null; error: string | null }>({ busy: false, hash: null, error: null });
  const vault = useRead<bigint>("SpendVault", "balanceOf", [owner], { refetchInterval: 5_000 });
  const amount = parseAmount(budget);
  const mine = id && id.owner?.toLowerCase() === owner.toLowerCase();

  const sendGas = async () => {
    if (!id || !w.walletClient || !w.publicClient) return;
    setGas({ busy: true, hash: null, error: null });
    try {
      const value = (await w.publicClient.getGasPrice()) * GAS_UNITS;
      const hash = await w.walletClient.sendTransaction({ account: w.walletClient.account, chain, to: id.address, value });
      await w.publicClient.waitForTransactionReceipt({ hash });
      setGas({ busy: false, hash, error: null });
      void w.refresh();
    } catch (e) {
      setGas({ busy: false, hash: null, error: explainError(e) });
    }
  };
  const end = async () => {
    if (!id || !w.publicClient) return;
    if (s.active && !(await tx.run({ label: "Revoke key", contract: "SpendVault", functionName: "revokeDelegate", args: [id.address] }))) return;
    try {
      const price = (await w.publicClient.getGasPrice()) * 2n;
      const left = (await w.publicClient.getBalance({ address: id.address })) - price * 21_000n;
      if (left > 0n) await id.walletClient.sendTransaction({ account: id.walletClient.account!, chain, to: owner, value: left, gas: 21_000n, gasPrice: price });
    } catch (e) {
      setGas({ busy: false, hash: null, error: `The key is revoked, but its leftover ${coin} could not be sent back. ${explainError(e)}` });
      return;
    }
    forgetSessionKey();
    onChange();
  };

  if (!mine)
    return (
      <Panel title="Session key">
        <div className="grid justify-items-start gap-4 text-sm">
          <p>A second key, kept only in this tab, signs each turn for you. It can spend up to a limit you set and nothing else. Without it, your wallet asks for two signatures per turn.</p>
          <Button size="sm" onClick={() => { createSessionKey(owner); onChange(); }}>Make a session key</Button>
        </div>
      </Panel>
    );
  const funded = s.gas !== undefined && s.gas > 0n;
  const vaultEnough = amount !== null && amount > 0n && vault.data !== undefined && vault.data >= amount;
  return (
    <Panel title="Session key">
      <div className="grid gap-5 text-sm">
        <Facts rows={[["Key", <AddressLink key="k" address={id.address} />], s.active && ["Can still spend", money(s.remaining)], s.active && ["Works for", <TimeLeft key="t" to={s.expiry} />], [`Its ${coin} for gas`, s.gas === undefined ? "—" : formatAmount(s.gas, { maxFraction: 6, symbol: coin })], ["In your vault", money(vault.data)]]} />
        {(!s.active || !funded) && (
          <ol className="grid gap-5">
            <Step n={1} done={s.active} title="Set the limit">
              <AmountField label="Most it may spend" value={budget} onChange={setBudget} max={(w.tokenBalance ?? 0n) + (vault.data ?? 0n)} maxLabel="Wallet and vault" />
              <label className="flex items-start gap-3 text-xs"><input type="checkbox" className="mt-0.5 size-4 accent-accent" checked={narrow} onChange={(e) => setNarrow(e.target.checked)} /><span>Only with the miner and model picked now</span></label>
              <div className="flex flex-wrap gap-3">
                {!vaultEnough && <Button size="sm" busy={tx.busy} disabled={!amount || (w.tokenBalance !== undefined && amount - (vault.data ?? 0n) > w.tokenBalance)} onClick={() => { const need = amount! - (vault.data ?? 0n); void tx.run({ label: "Put tokens in your vault", contract: "SpendVault", functionName: "deposit", args: [need], approve: { spender: "SpendVault", amount: need } }); }}>Put it in your vault</Button>}
                {vaultEnough && <Button size="sm" busy={tx.busy} disabled={now === null || (narrow && !offer)} onClick={() => void tx.run({
                  label: "Set the key's limit", contract: "SpendVault", functionName: "setDelegate",
                  args: [id.address, { totalBudget: amount, perChannelCap: amount, perDayCap: amount, expiry: BigInt(now! + 86_400), anyMiner: !narrow, anyModel: !narrow }, narrow ? [offer!.miner.address] : [], narrow ? [model!.modelHash] : []],
                })}>Allow it for 24 hours</Button>}
              </div>
              <TxStatus tx={tx} />
            </Step>
            <Step n={2} done={funded} title={`Give it ${coin} for gas`}>
              <p className="text-muted">The key sends its own transactions. What it does not use comes back when you end it.</p>
              <div><Button size="sm" busy={gas.busy} disabled={!s.active} onClick={() => void sendGas()}>Send gas money</Button></div>
            </Step>
          </ol>
        )}
        {gas.error && <p role="alert" className="text-danger">{gas.error}</p>}
        {gas.hash && <p className="text-xs text-muted">Sent <TxLink hash={gas.hash} copy={false} /></p>}
        <div className="flex flex-wrap gap-3">
          <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => void end()}>End this key</Button>
          {!s.active && !!vault.data && <Button size="sm" variant="ghost" busy={tx.busy} onClick={() => void tx.run({ label: "Withdraw from vault", contract: "SpendVault", functionName: "withdraw", args: [vault.data] })}>Take the vault balance back</Button>}
        </div>
        {s.active && funded && <TxStatus tx={tx} />}
        <p className="text-xs text-muted">Close open channels before you end the key. If this tab closes first, your wallet can still end them from the session page.</p>
      </div>
    </Panel>
  );
}
