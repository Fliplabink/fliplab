"use client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { MinerState as State, type MinerDetail, type WorkSummary } from "@infer/protocol";
import { erc20Abi, type Abi, type Address } from "viem";
import { AddressLink, Button, Chip, Field, Input, Modal, Panel } from "@/components/ui";
import { brand } from "@/config/brand";
import { useApi } from "@/lib/api";
import { coin } from "@/lib/chain";
import { minerAccountAbi, minerAccounts, useContracts } from "@/lib/deployment";
import { formatAmount, parseAmount } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { AmountField, Facts, money, TextLink, ticker, TimeLeft } from "@/features/shared/bits";
import { same, useChainNow, usePages, useRead } from "@/features/shared/chain";
import { Earnings } from "./earnings";
import { readKey, type KeyInput } from "./key";
import { stakeRule, waits } from "./leave";

const none = "0x0000000000000000000000000000000000000000";
const factory = minerAccounts as { address: Address; abi: Abi } | null;
const accountAbi = minerAccountAbi as unknown as Abi;
/** ETH for the mining key's first transactions. */
const FIRST_COSTS = "0.0001";

export type Account = { address: Address; operator: Address; state: number; stake: bigint; stakeWaiting: boolean; waiting: bigint; withdrawableAt: number; activeWork: bigint; frozen: boolean };

/** Channels given back in one transaction. */
const GIVE_AT_ONCE = 50;

/** Every miner account of this wallet, newest first, read from the contracts. */
function useMinerAccounts(owner: Address | undefined) {
  const { publicClient } = useWallet();
  const c = useContracts();
  return useQuery({
    queryKey: ["miner-accounts", owner], enabled: !!publicClient && !!c && !!factory && !!owner, refetchInterval: 10_000,
    queryFn: async (): Promise<Account[]> => {
      const read = <T,>(at: { address: Address; abi: Abi }, functionName: string, args: readonly unknown[] = []) => publicClient!.readContract({ ...at, functionName, args }) as Promise<T>;
      const registry = c!.MinerRegistry as unknown as { address: Address; abi: Abi };
      const list = await read<readonly Address[]>(factory!, "accountsOf", [owner]);
      return Promise.all([...list].reverse().map(async (address) => {
        const [operator, state, stake, waiting, withdrawableAt, activeWork, frozen, stakeWaiting] = await Promise.all([
          read<Address>({ address, abi: accountAbi }, "operator"), read<number>(registry, "stateOf", [address]), read<bigint>(registry, "stakeOf", [address]),
          read<bigint>({ address: c!.InferenceToken.address, abi: erc20Abi as unknown as Abi }, "balanceOf", [address]),
          read<bigint>(registry, "withdrawableAtOf", [address]), read<bigint>(registry, "activeWorkOf", [address]), read<boolean>(registry, "isFrozen", [address]),
          read<boolean>({ address, abi: accountAbi }, "stakeWaiting"),
        ]);
        return { address, operator, state: Number(state), stake, waiting, withdrawableAt: Number(withdrawableAt), activeWork, frozen, stakeWaiting };
      }));
    },
  });
}

/** Address of a mining key. A pasted secret is dropped before it reaches the page's state. */
function KeyField({ text, onChange, owner, inUse }: { text: string; onChange: (text: string, key: Address | null) => void; owner: Address | undefined; inUse?: ReactNode }) {
  const [warning, setWarning] = useState<string>();
  const now = readKey(text, owner);
  return (
    <Field label="Mining key address" hint="The miner software shows it. It starts with 0x and is public." error={warning ?? now.error ?? inUse}>
      <Input
        value={text} placeholder="0x…" autoCapitalize="none" autoCorrect="off"
        onChange={(e) => {
          const k: KeyInput = readKey(e.target.value, owner);
          setWarning(k.secret ? k.error : undefined);
          onChange(k.secret ? "" : e.target.value, k.address);
        }}
      />
    </Field>
  );
}

/** The key from `/miner?key=0x…`. A secret in the link is removed from the address bar and reported. */
function useLinkedKey() {
  const [linked, setLinked] = useState<{ text: string; warning?: string }>({ text: "" });
  useEffect(() => {
    const text = new URLSearchParams(window.location.search).get("key")?.trim() ?? "";
    const k = readKey(text, undefined);
    if (k.secret) window.history.replaceState(null, "", window.location.pathname);
    if (text) setLinked(k.secret ? { text: "", warning: "The link you opened held what looks like a private key. It was removed, but treat that key as known to others: stop using it and move what it holds. A correct link holds only an address." } : { text });
  }, []);
  return linked;
}

function OpenAccount() {
  const w = useWallet();
  const tx = useTx();
  const linked = useLinkedKey();
  const [text, setText] = useState("");
  const [costs, setCosts] = useState(FIRST_COSTS);
  useEffect(() => { if (linked.text) setText(linked.text); }, [linked.text]);
  const key = readKey(text, w.address).address;
  const required = useRead<bigint>("MinerRegistry", "requiredStake", [0n]);
  const accounts = useMinerAccounts(w.address);
  const used = key ? accounts.data?.find((a) => same(a.operator, key)) : undefined;
  const stake = required.data;
  const value = costs.trim() === "" ? 0n : parseAmount(costs);
  const poor = stake !== undefined && w.tokenBalance !== undefined && w.tokenBalance < stake;
  const poorCoin = value !== null && w.coinBalance !== undefined && value >= w.coinBalance;
  const ready = !!factory && !!key && !!stake && value !== null && !poor && !poorCoin && !used && accounts.data !== undefined;
  return (
    <Panel title="Stake from your main wallet">
      <form
        className="grid max-w-3xl gap-6"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready || !factory) return;
          const done = await tx.run({ label: "Stake for this miner", contract: factory, functionName: "open", args: [key, stake], value, approve: { spender: factory.address, amount: stake }, errorAbis: [accountAbi] });
          if (done) setText("");
        }}
      >
        <div className="grid max-w-prose gap-3 text-sm text-muted">
          <p>Your main wallet puts up the stake and stays its owner. A separate mining key on the GPU machine does the work.</p>
          <ul className="grid list-disc gap-1 pl-5">
            <li>The private key of your main wallet is never entered anywhere, not here and not in the miner software.</li>
            <li>The mining key cannot take the stake or the earnings. Both can only go to your main wallet.</li>
            <li>A stolen mining key can still do false work in your miner&apos;s name, and proven fraud costs the whole stake. If that happens, stop the key on this page at once.</li>
          </ul>
        </div>
        {linked.warning && <p role="alert" className="border border-danger p-4 text-sm">{linked.warning}</p>}
        <KeyField text={text} onChange={setText} owner={w.address} inUse={used && "This key already works for one of your miner accounts below. If that account is empty, stop the key there first."} />
        <Facts rows={[["Stake required", stake === undefined ? "—" : money(stake)], ["Your balance", w.tokenBalance === undefined ? "—" : money(w.tokenBalance)]]} />
        {poor && <p role="alert" className="text-xs text-danger">Your {ticker} balance is below the required stake.</p>}
        <div className="grid gap-1.5 sm:max-w-sm">
          <AmountField label="For the mining key's network fees" symbol={coin} value={costs} onChange={setCosts} hint={`Sent to the mining key in the same transaction. It belongs to that key, so send only what it needs.${w.coinBalance === undefined ? "" : ` You have ${formatAmount(w.coinBalance, { symbol: coin, maxFraction: 6 })}.`}`} />
          {poorCoin && <p role="alert" className="text-xs text-danger">Your {coin} balance is too low for that and your own network fees.</p>}
        </div>
        <p className="border border-danger p-4 text-sm">If fraud is proven, the whole stake is taken and this miner is banned for good. {stakeRule}</p>
        <div><Button type="submit" busy={tx.busy} disabled={!ready}>{stake === undefined ? "Stake" : `Stake ${money(stake, 0)}`}</Button></div>
        <TxStatus tx={tx} />
      </form>
    </Panel>
  );
}

export type Step = "waiting" | "empty" | "active" | "leaving" | "banned";
export function stepOf(a: Pick<Account, "state" | "stakeWaiting">): Step {
  if (a.state === State.Active) return "active";
  if (a.state === State.Unstaking) return "leaving";
  if (a.state === State.Ejected) return "banned";
  return a.stakeWaiting ? "waiting" : "empty";
}
const stepText: Record<Step, string> = { waiting: "Waiting for the miner to start", empty: "Empty", active: "Active", leaving: "Leaving", banned: "Banned" };
/** Why the stake cannot be withdrawn yet, or null when it can. */
export function withdrawBlock(a: Pick<Account, "activeWork" | "frozen" | "withdrawableAt">, now: number | null): string | null {
  if (a.activeWork > 0n) return "Some work is still in its challenge window.";
  if (a.frozen) return "A dispute is open.";
  return waits(a.withdrawableAt, now) ? "The waiting period is still running." : null;
}

export function AccountCard({ a }: { a: Account }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const [ask, setAsk] = useState<"replace" | "stop" | "leave" | "give" | null>(null);
  const [text, setText] = useState("");
  const [add, setAdd] = useState("");
  const [fees, setFees] = useState(false);
  const api = useApi<MinerDetail>(fees ? `/v1/miners/${a.address}` : null);
  const step = stepOf(a);
  const stopped = same(a.operator, none);
  const key = readKey(text, w.address).address;
  const amount = parseAmount(add);
  const required = useRead<bigint>("MinerRegistry", "requiredStake", [0n]).data;
  const short = required !== undefined && w.tokenBalance !== undefined && w.tokenBalance < required;
  const blocked = withdrawBlock(a, now);
  const channels = usePages<WorkSummary>(step === "leaving" && a.activeWork > 0n ? `/v1/channels?miner=${a.address}&status=Open` : null, { limit: GIVE_AT_ONCE });
  const openChannels = (channels.data ?? []).map((c) => c.id);
  const registered = step !== "waiting" && step !== "empty";
  const run = (label: string, functionName: string, args: readonly unknown[] = [], approve?: bigint) =>
    tx.run({ label, contract: { address: a.address, abi: accountAbi }, functionName, args, ...(factory ? { errorAbis: [factory.abi] } : {}), ...(approve ? { approve: { spender: a.address, amount: approve } } : {}) });
  const open = (what: typeof ask) => { tx.reset(); setText(""); setAsk(what); };
  return (
    <li className="grid gap-5 border-t border-line p-4 first:border-0 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-bold"><AddressLink address={a.address} {...(registered ? { internal: `/miners/${a.address}` } : {})} /></h3>
        <Chip tone={step === "active" ? "ok" : step === "banned" ? "danger" : step === "waiting" ? "accent" : "muted"}>{stepText[step]}</Chip>
      </div>
      <Facts rows={[
        registered && ["Stake", money(a.stake)],
        step === "waiting" && ["Stake, not registered yet", money(a.waiting)],
        ["Mining key", stopped ? "None. The old key is stopped" : <AddressLink key="k" address={a.operator} />],
        (registered || a.waiting > 0n) && step !== "waiting" && ["Earnings waiting", money(a.waiting)],
        step === "leaving" && ["Can be withdrawn", waits(a.withdrawableAt, now) ? <TimeLeft key="t" to={a.withdrawableAt} /> : blocked ? "Not yet" : "Now"],
      ]} />
      {step === "waiting" && <p className="max-w-prose text-sm text-muted">{stopped ? "Set a new mining key, or take the stake back." : "Start the miner software with this mining key. It registers the miner with this stake by itself. Until then you can take the stake back at any time."} <TextLink href="/docs/miners">Miner guide</TextLink></p>}
      {step === "empty" && <p className="max-w-prose text-sm text-muted">Nothing is staked here. {stopped ? "Set a mining key before you stake again." : "You can stake again, and the miner registers by itself. Or stop the key if you want to use it for a new miner account."}</p>}
      {step === "banned" && <p className="max-w-prose text-sm text-danger">Fraud was upheld against this miner and its stake was taken. It cannot register again.</p>}
      {stopped && (step === "active" || step === "leaving") && <p role="alert" className="border border-danger p-4 text-sm">No key can work for this miner now, so nobody can answer a dispute. An unanswered dispute ends as fraud and costs the stake. Set a new mining key.</p>}
      {step === "active" && (
        <form className="grid gap-3 sm:max-w-sm" onSubmit={async (e) => { e.preventDefault(); if (amount && (await run("Add stake", "addStake", [amount], amount))) setAdd(""); }}>
          <AmountField label="Add stake" value={add} onChange={setAdd} max={w.tokenBalance} hint="More stake lets the miner accept more open sessions at once." />
          <div><Button type="submit" size="sm" variant="secondary" busy={tx.busy} disabled={!amount || (w.tokenBalance !== undefined && amount > w.tokenBalance)}>Add stake</Button></div>
        </form>
      )}
      <div className="flex flex-wrap gap-3">
        {step === "waiting" && <Button size="sm" busy={tx.busy} onClick={() => void run("Take the stake back", "withdraw")}>Take the stake back</Button>}
        {step === "empty" && !stopped && <Button size="sm" busy={tx.busy} disabled={!required || short} onClick={() => void run("Stake again", "restake", [required], required)}>{required ? `Stake ${money(required, 0)} again` : "Stake again"}</Button>}
        {(registered || (step === "empty" && a.waiting > 0n)) && <Button size="sm" busy={tx.busy} disabled={a.waiting === 0n} onClick={() => void run("Pay out earnings", "payOut")}>Pay out earnings</Button>}
        {step === "leaving" && <Button size="sm" busy={tx.busy} disabled={!!blocked} onClick={() => void run("Withdraw stake", "withdraw")}>Withdraw stake</Button>}
        {step !== "banned" && <Button size="sm" variant="secondary" onClick={() => open("replace")}>{stopped ? "Set a mining key" : "Replace mining key"}</Button>}
        {!stopped && <Button size="sm" variant="danger" onClick={() => open("stop")}>Stop the key now</Button>}
        {step === "active" && <Button size="sm" variant="secondary" onClick={() => open("leave")}>Leave and take the stake back</Button>}
        {(registered || step === "empty") && <Button size="sm" variant="ghost" aria-expanded={fees} onClick={() => setFees(!fees)}>{fees ? "Hide fees from work" : "Fees from work"}</Button>}
      </div>
      {step === "leaving" && blocked && (
        <div className="grid max-w-prose justify-items-start gap-3 text-sm text-muted">
          <p>The stake cannot be withdrawn yet. {blocked}{a.activeWork > 0n && ` Open jobs: ${a.activeWork}${openChannels.length ? `, of which ${openChannels.length}${channels.hasNextPage ? " or more" : ""} are channels that customers can still use` : ""}. Finished work stays open until its challenge window ends.`}</p>
          {channels.isError && !channels.data && <p role="alert">The list of open channels could not be loaded.</p>}
          {openChannels.length > 0 && <Button size="sm" variant="secondary" onClick={() => open("give")}>Give open channels back</Button>}
        </div>
      )}
      {!ask && <TxStatus tx={tx} />}
      {fees && (
        <div className="grid gap-3">
          <p className="max-w-prose text-xs text-muted">Fees whose challenge window has closed first move to this miner account. After that, Pay out earnings sends them to your main wallet.</p>
          <Earnings miner={a.address} api={api.data} />
        </div>
      )}
      <Modal open={ask === "replace"} onClose={() => setAsk(null)} title={stopped ? "Set a mining key" : "Replace mining key"}>
        <form className="grid gap-4 text-sm" onSubmit={async (e) => { e.preventDefault(); if (key && (await run("Change mining key", "setOperator", [key]))) setAsk(null); }}>
          <p>{stopped ? "The new key can work as soon as this is confirmed." : "The old key can do nothing from the moment this is confirmed."} The new key needs a little {coin} for network fees and the miner software running with it.</p>
          <KeyField text={text} onChange={setText} owner={w.address} inUse={key && same(key, a.operator) ? "This is already the mining key." : undefined} />
          <div><Button type="submit" busy={tx.busy} disabled={!key || same(key, a.operator)}>Save on-chain</Button></div>
          <TxStatus tx={tx} />
        </form>
      </Modal>
      <Modal open={ask === "stop"} onClose={() => setAsk(null)} title="Stop the key now">
        <div className="grid gap-4 text-sm">
          <p>The mining key can do nothing for this miner from the moment this is confirmed. The stake and the earnings stay yours.</p>
          {registered && step !== "banned" && <p>Work in progress stops too, and nobody can answer a dispute until you set a new key. An unanswered dispute ends as fraud and costs the stake, so set a new key soon.</p>}
          <div><Button variant="danger" busy={tx.busy} onClick={async () => { if (await run("Stop the key", "setOperator", [none])) setAsk(null); }}>Stop the key</Button></div>
          <TxStatus tx={tx} />
        </div>
      </Modal>
      <Modal open={ask === "give"} onClose={() => setAsk(null)} title="Give open channels back">
        <div className="grid gap-4 text-sm">
          <p>{openChannels.length} open {openChannels.length === 1 ? "channel goes" : "channels go"} back to the customers{channels.hasNextPage && `. There are more: do it again afterwards for the next ${GIVE_AT_ONCE}`}.</p>
          <p role="alert" className="border border-danger p-4">The customers get all the money in these channels back, and this miner loses the pay for any work it has done in them. If you want that pay, keep the miner software running instead: it closes used channels before they run out, and gives back channels that nobody has used by itself.</p>
          <div><Button variant="danger" busy={tx.busy} disabled={!openChannels.length} onClick={async () => { if (await run("Give channels back", "leave", [openChannels.slice(0, GIVE_AT_ONCE)])) setAsk(null); }}>Give them back</Button></div>
          <TxStatus tx={tx} />
        </div>
      </Modal>
      <Modal open={ask === "leave"} onClose={() => setAsk(null)} title="Leave and take the stake back">
        <div className="grid gap-4 text-sm">
          <p>The miner stops getting new work right away. {stakeRule}</p>
          {a.activeWork > 0n || a.frozen
            ? <p>This miner still has {a.frozen ? "an open dispute" : "work that is not over"}, so the stake stays locked for now and can still be taken for fraud. Come back here to withdraw it. Keep the miner software running until then, so that it can answer disputes.</p>
            : <p>Nothing is open now. The stake and the earnings in this miner account go to your main wallet in the same transaction.</p>}
          <p>A miner that leaves gets no {brand.token.early} for that whole day (UTC).</p>
          <div><Button variant="danger" busy={tx.busy} onClick={async () => { if (await run("Leave", "leave", [[]])) setAsk(null); }}>Leave</Button></div>
          <TxStatus tx={tx} />
        </div>
      </Modal>
    </li>
  );
}

/** Stake of the connected wallet that a separate mining key works with. Only shown where the MinerAccounts contract exists. */
export function MinerAccountsSection() {
  const w = useWallet();
  const q = useMinerAccounts(w.address);
  return (
    <div className="mb-6 grid gap-6">
      {q.isError && !q.data && <p role="alert" className="border border-danger p-4 text-sm">Your miner accounts could not be read. The network did not answer. <button type="button" className="underline underline-offset-4" onClick={() => void q.refetch()}>Try again</button></p>}
      {!!q.data?.length && <Panel title="Your miner accounts" flush><ul>{q.data.map((a) => <AccountCard key={a.address} a={a} />)}</ul></Panel>}
      <OpenAccount key={w.address} />
    </div>
  );
}
