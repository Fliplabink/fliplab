"use client";
import { useEffect, useState } from "react";
import { stringToHex } from "viem";
import { MinerState as State, sha256Hex, type Hex, type MinerDetail } from "@infer/protocol";
import { params } from "@infer/config";
import { AddressLink, Button, Chip, DemoBadge, EmptyState, Field, HashLink, Input, LinkButton, Modal, PageHeader, Panel, Select, Stat, Table, Td, Th, TimeAgo, AuditReport } from "@/components/ui";
import { brand } from "@/config/brand";
import { useApi } from "@/lib/api";
import { formatBps, formatInt, parseAmount } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { AmountField, DisputeTable, Facts, money, TextLink, TimeLeft } from "@/features/shared/bits";
import { isHash, useChainNow, useRead } from "@/features/shared/chain";
import { minerAccounts } from "@/lib/deployment";
import { MinerAccountsSection } from "./accounts";
import { Earnings } from "./earnings";
import { stakeRule, waits } from "./leave";

type Listing = { modelHash: Hex; modelId: string; priceInPerM: bigint; priceOutPerM: bigint };
type Draft = { modelId: string; modelHash: string; priceIn: string; priceOut: string };
const emptyDraft: Draft = { modelId: "", modelHash: "", priceIn: "", priceOut: "" };

function readDraft(d: Draft): Listing | null {
  const priceInPerM = parseAmount(d.priceIn);
  const priceOutPerM = parseAmount(d.priceOut);
  if (!d.modelId.trim() || new TextEncoder().encode(d.modelId.trim()).length > 100 || !isHash(d.modelHash.trim()) || priceInPerM === null || priceOutPerM === null) return null;
  return { modelId: d.modelId.trim(), modelHash: d.modelHash.trim() as Hex, priceInPerM, priceOutPerM };
}
export function endpointError(url: string): string | undefined {
  if (!url) return undefined;
  if (new TextEncoder().encode(url).length > params.miner.maxEndpointBytes) return `Use ${params.miner.maxEndpointBytes} bytes or fewer.`;
  try {
    const u = new URL(url);
    const local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol !== "https:" && !local) return "The endpoint must start with https://.";
    if (u.search || u.hash) return "Leave out the part after ? or #.";
  } catch {
    return "Enter a full URL, for example https://miner.example.org.";
  }
  return undefined;
}

function ModelFields({ draft, onChange, lockHash }: { draft: Draft; onChange: (d: Draft) => void; lockHash?: boolean }) {
  const [manifestError, setManifestError] = useState<string>();
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });
  const hashBad = draft.modelHash !== "" && !isHash(draft.modelHash.trim());
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Model id" hint="The name buyers will see"><Input value={draft.modelId} maxLength={100} onChange={(e) => set({ modelId: e.target.value })} /></Field>
      <Field label="Weights hash" hint="The miner software prints this" error={hashBad ? "A weights hash is 0x followed by 64 hex characters." : manifestError}><Input value={draft.modelHash} readOnly={lockHash} onChange={(e) => set({ modelHash: e.target.value })} placeholder="0x…" /></Field>
      <AmountField label="Input price per 1M tokens" value={draft.priceIn} onChange={(priceIn) => set({ priceIn })} />
      <AmountField label="Output price per 1M tokens" value={draft.priceOut} onChange={(priceOut) => set({ priceOut })} />
      {!lockHash && (
        <label className="text-xs text-muted sm:col-span-2">
          Or read the hash from a manifest file (lines of sha256 and path). It is hashed here and not uploaded.
          <input
            type="file" className="mt-1.5 block w-full text-xs text-fg file:mr-3 file:min-h-9 file:border file:border-line-strong file:bg-bg file:px-3 file:text-fg"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              const text = await f.text();
              if (!/^([0-9a-f]{64} {2}\S.*\n)+$/.test(text)) return setManifestError("That file is not a manifest. Each line must be a sha256, two spaces and a path.");
              setManifestError(undefined);
              set({ modelHash: sha256Hex(stringToHex(text)) });
            }}
          />
        </label>
      )}
    </div>
  );
}

function Register({ onDone }: { onDone: () => void }) {
  const w = useWallet();
  const tx = useTx();
  const [endpoint, setEndpoint] = useState("");
  const [capacity, setCapacity] = useState("0");
  const [tier, setTier] = useState("0");
  const [draft, setDraft] = useState(emptyDraft);
  const [stake, setStake] = useState("");
  const hard = useRead<Hex>("MinerRegistry", "attestationVerifier");
  const gn = /^\d{1,18}$/.test(capacity) ? BigInt(capacity) : null;
  const required = useRead<bigint>("MinerRegistry", "requiredStake", gn === null ? null : [gn]);
  const amount = stake === "" ? required.data : parseAmount(stake);
  const listing = readDraft(draft);
  const bad = endpointError(endpoint);
  const low = amount !== null && amount !== undefined && required.data !== undefined && amount < required.data;
  const poor = amount !== null && amount !== undefined && w.tokenBalance !== undefined && amount > w.tokenBalance;
  const ready = endpoint && !bad && listing && gn !== null && amount && !low && !poor;
  const hardOn = !!hard.data && !/^0x0+$/.test(hard.data);
  return (
    <Panel title="Register this wallet as a miner">
      <form
        className="grid max-w-3xl gap-6"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready || !listing) return;
          const done = await tx.run({ label: "Register miner", contract: "MinerRegistry", functionName: "register", args: [endpoint, [listing], Number(tier), gn, amount], approve: { spender: "MinerRegistry", amount } });
          if (done) onDone();
        }}
      >
        <p className="text-sm text-muted">Set up the miner software first, so its endpoint answers. <TextLink href="/docs/miners">Miner guide</TextLink></p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Public endpoint" error={bad} hint="HTTPS address where your miner software answers"><Input type="url" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="https://" /></Field>
          <Field label="Declared capacity (Gn)" hint="More capacity needs a larger bond"><Input inputMode="numeric" value={capacity} onChange={(e) => setCapacity(e.target.value.trim())} /></Field>
          {hardOn && <Field label="Tier"><Select value={tier} onChange={(e) => setTier(e.target.value)}><option value="0">SOFT, ordinary GPUs</option><option value="1">HARD, attested hardware</option></Select></Field>}
        </div>
        <fieldset className="grid gap-3"><legend className="mb-2 font-bold">First model</legend><ModelFields draft={draft} onChange={setDraft} /></fieldset>
        <div className="grid gap-4 sm:max-w-sm">
          <AmountField label="Stake" optional value={stake} onChange={setStake} max={w.tokenBalance} hint={required.data !== undefined ? `At least ${money(required.data)} for this capacity. Leave empty to stake exactly that.` : undefined} />
          {low && <p role="alert" className="text-xs text-danger">That is below the required stake.</p>}
          {poor && stake === "" && <p role="alert" className="text-xs text-danger">Your balance is below the required stake.</p>}
        </div>
        <p className="border border-danger p-4 text-sm">If fraud is proven, the whole stake is taken and this address is banned for good. {stakeRule}</p>
        <div><Button type="submit" busy={tx.busy} disabled={!ready}>Stake and register</Button></div>
        <TxStatus tx={tx} />
      </form>
    </Panel>
  );
}

function Models({ models, active }: { models: Listing[]; active: boolean }) {
  const tx = useTx();
  const [edit, setEdit] = useState<{ draft: Draft; existing: boolean } | null>(null);
  const listing = edit && readDraft(edit.draft);
  const plain = (v: bigint) => money(v, 18).split(" ")[0]!.replace(/,/g, "");
  return (
    <Panel title="Models and prices" flush actions={active && <Button size="sm" variant="secondary" onClick={() => { tx.reset(); setEdit({ draft: emptyDraft, existing: false }); }}>Add a model</Button>}>
      {models.length ? (
        <Table caption="Your models" head={<><Th>Model</Th><Th num>Input, per 1M</Th><Th num>Output, per 1M</Th><Th>Weights hash</Th><Th><span className="sr-only">Actions</span></Th></>}>
          {models.map((m) => (
            <tr key={m.modelHash}>
              <Td>{m.modelId}</Td><Td num>{money(m.priceInPerM)}</Td><Td num>{money(m.priceOutPerM)}</Td><Td><HashLink hash={m.modelHash} label="weights hash" /></Td>
              <Td className="text-right">
                {active && <span className="inline-flex gap-2">
                  <Button size="sm" variant="secondary" aria-label={`Change prices of ${m.modelId}`} onClick={() => { tx.reset(); setEdit({ existing: true, draft: { modelId: m.modelId, modelHash: m.modelHash, priceIn: plain(m.priceInPerM), priceOut: plain(m.priceOutPerM) } }); }}>Edit</Button>
                  <Button size="sm" variant="ghost" aria-label={`Remove ${m.modelId}`} busy={tx.busy} onClick={() => void tx.run({ label: "Remove model", contract: "MinerRegistry", functionName: "removeModel", args: [m.modelHash] })}>Remove</Button>
                </span>}
              </Td>
            </tr>
          ))}
        </Table>
      ) : <EmptyState title="No models listed">You cannot receive work until you list at least one model.</EmptyState>}
      {!edit && tx.state.phase !== "idle" && <div className="p-4"><TxStatus tx={tx} /></div>}
      <Modal open={!!edit} onClose={() => setEdit(null)} title={edit?.existing ? "Change prices" : "Add a model"}>
        {edit && (
          <form className="grid gap-5" onSubmit={async (e) => { e.preventDefault(); if (listing && (await tx.run({ label: edit.existing ? "Change prices" : "Add model", contract: "MinerRegistry", functionName: "setModel", args: [listing] }))) setEdit(null); }}>
            <ModelFields draft={edit.draft} lockHash={edit.existing} onChange={(draft) => setEdit({ ...edit, draft })} />
            <p className="text-xs text-muted">Sessions already paid for keep their fee. In an open channel the buyer sees the new price before signing the next turn.</p>
            <div><Button type="submit" busy={tx.busy} disabled={!listing}>Save on-chain</Button></div>
            <TxStatus tx={tx} />
          </form>
        )}
      </Modal>
    </Panel>
  );
}

function StakeBox({ stake, state, endpoint, capacity, withdrawableAt, activeWork, frozen }: { stake: bigint; state: number; endpoint: string; capacity: bigint; withdrawableAt: number | null; activeWork: bigint; frozen: boolean }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const [add, setAdd] = useState("");
  const [leaving, setLeaving] = useState(false);
  const amount = parseAmount(add);
  const blocked = activeWork > 0n ? "Some work is still in its challenge window." : frozen ? "A dispute is open." : waits(withdrawableAt, now) ? "The waiting period is still running." : null;
  return (
    <Panel title="Stake">
      <div className="grid gap-5">
        <Facts rows={[["Staked", money(stake)], ["Endpoint", endpoint], ["Declared capacity", `${formatInt(capacity)} Gn`], state === State.Unstaking && ["Can be withdrawn", waits(withdrawableAt, now) ? <TimeLeft key="t" to={withdrawableAt} /> : blocked ? "Not yet" : "Now"]]} />
        {state === State.Active && (
          <form className="grid gap-3" onSubmit={async (e) => { e.preventDefault(); if (amount && (await tx.run({ label: "Add stake", contract: "MinerRegistry", functionName: "addStake", args: [amount], approve: { spender: "MinerRegistry", amount } }))) setAdd(""); }}>
            <AmountField label="Add stake" value={add} onChange={setAdd} max={w.tokenBalance} hint="More stake lets you accept more open sessions at once." />
            <div className="flex flex-wrap gap-3"><Button type="submit" size="sm" busy={tx.busy} disabled={!amount}>Add stake</Button><Button size="sm" variant="danger" onClick={() => setLeaving(true)}>Leave the network</Button></div>
          </form>
        )}
        {state === State.Unstaking && (
          <div className="grid justify-items-start gap-2">
            <Button size="sm" busy={tx.busy} disabled={!!blocked} onClick={() => void tx.run({ label: "Withdraw stake", contract: "MinerRegistry", functionName: "withdrawStake" })}>Withdraw stake</Button>
            {blocked && <p className="text-xs text-muted">Not yet. {blocked}</p>}
          </div>
        )}
        {!leaving && <TxStatus tx={tx} />}
      </div>
      <Modal open={leaving} onClose={() => setLeaving(false)} title="Leave the network">
        <div className="grid gap-4 text-sm">
          <p>You stop getting new work right away. {stakeRule} Until then it can still be taken for fraud, so keep the miner software running.</p>
          <p>These are two steps: leave here, then press Withdraw stake. A miner that leaves gets no {brand.token.early} for that whole day (UTC).</p>
          <div><Button variant="danger" busy={tx.busy} onClick={async () => { if (await tx.run({ label: "Leave the network", contract: "MinerRegistry", functionName: "requestUnstake" })) setLeaving(false); }}>Leave the network</Button></div>
          <TxStatus tx={tx} />
        </div>
      </Modal>
    </Panel>
  );
}

function Listing({ endpoint, capacity }: { endpoint: string; capacity: bigint }) {
  const tx = useTx();
  const [url, setUrl] = useState(endpoint);
  const [gn, setGn] = useState(capacity.toString());
  useEffect(() => { setUrl(endpoint); setGn(capacity.toString()); }, [endpoint, capacity]);
  const bad = endpointError(url);
  const valid = url && !bad && /^\d{1,18}$/.test(gn) && (url !== endpoint || gn !== capacity.toString());
  return (
    <Panel title="Endpoint and capacity">
      <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (valid) void tx.run({ label: "Update listing", contract: "MinerRegistry", functionName: "updateMiner", args: [url, BigInt(gn)] }); }}>
        <Field label="Public endpoint" error={bad}><Input type="url" value={url} onChange={(e) => setUrl(e.target.value)} /></Field>
        <Field label="Declared capacity (Gn)" hint="Raising it needs enough stake first"><Input inputMode="numeric" value={gn} onChange={(e) => setGn(e.target.value.trim())} /></Field>
        <div><Button type="submit" size="sm" busy={tx.busy} disabled={!valid}>Save on-chain</Button></div>
        <TxStatus tx={tx} />
      </form>
    </Panel>
  );
}

function Heartbeat({ capacity, api }: { capacity: readonly [bigint, bigint, bigint] | undefined; api: MinerDetail | undefined }) {
  const tx = useTx();
  const [load, setLoad] = useState("0");
  return (
    <Panel title="Heartbeat">
      <div className="grid gap-5">
        <Facts rows={[["Last on-chain", <TimeAgo key="c" at={capacity ? Number(capacity[2]) : null} />], ["Last reported off-chain", <TimeAgo key="r" at={api?.reportedLastSeen} />], ["Load", capacity ? formatInt(capacity[1]) : "—"]]} />
        <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (/^\d{1,18}$/.test(load)) void tx.run({ label: "Send heartbeat", contract: "MinerRegistry", functionName: "heartbeat", args: [BigInt(load)] }); }}>
          <Field label="Current load (Gn)" hint="The miner software sends these by itself. Use this only to check that your key works."><Input inputMode="numeric" value={load} onChange={(e) => setLoad(e.target.value.trim())} /></Field>
          <div><Button type="submit" size="sm" variant="secondary" busy={tx.busy} disabled={!/^\d{1,18}$/.test(load)}>Send heartbeat</Button></div>
          <TxStatus tx={tx} />
        </form>
      </div>
    </Panel>
  );
}

function Console() {
  const w = useWallet();
  const me = w.address!;
  const state = useRead<number>("MinerRegistry", "stateOf", [me]);
  const known = state.data !== undefined && state.data !== State.None;
  const args = known ? [me] : null;
  const stake = useRead<bigint>("MinerRegistry", "stakeOf", args);
  const capacity = useRead<readonly [bigint, bigint, bigint]>("MinerRegistry", "capacityOf", args);
  const models = useRead<readonly Listing[]>("MinerRegistry", "modelsOf", args);
  const endpoint = useRead<string>("MinerRegistry", "endpointOf", args);
  const exposure = useRead<bigint>("MinerRegistry", "lockedExposureOf", args);
  const work = useRead<bigint>("MinerRegistry", "activeWorkOf", args);
  const frozen = useRead<boolean>("MinerRegistry", "isFrozen", args);
  const suspended = useRead<boolean>("MinerRegistry", "isSuspended", args);
  const reg = useRead<{ maxOpenExposureBps: bigint }>("MinerRegistry", "getParams");
  const api = useApi<MinerDetail>(known ? `/v1/miners/${me}` : null);
  if (state.isError) return <Panel flush><EmptyState title="Your miner state could not be read" action={<Button size="sm" variant="secondary" onClick={() => void state.refetch()}>Try again</Button>}>The network did not answer.</EmptyState></Panel>;
  if (state.data === undefined) return <Panel><p className="text-sm text-muted">Reading your miner state.</p></Panel>;
  if (state.data === State.None) return <Register onDone={() => void state.refetch()} />;
  const limit = stake.data !== undefined && reg.data ? (stake.data * BigInt(reg.data.maxOpenExposureBps)) / 10_000n : undefined;
  const disputes = (api.data?.disputes ?? []).filter((d) => d.status !== "Resolved");
  const urgent = disputes.filter((d) => d.status === "AwaitingResponse" || d.status === "Bisecting");
  return (
    <div className="grid gap-6">
      {state.data === State.Ejected && <div role="alert" className="border border-danger p-4 text-sm">This address is banned. Fraud was upheld against it and its stake was taken. It cannot register again.</div>}
      {urgent.length > 0 && <div role="alert" className="flex flex-wrap items-center justify-between gap-4 border border-danger p-4 text-sm"><span>{urgent.length === 1 ? "One dispute needs" : `${urgent.length} disputes need`} a response. If the deadline passes without one, the verdict is fraud.</span><LinkButton size="sm" variant="danger" href={`/disputes/${urgent[0]!.id}`}>Respond</LinkButton></div>}
      <Panel>
        <div className="grid grid-cols-2 gap-6 lg:grid-cols-4">
          <Stat label="State" value={state.data === State.Ejected ? "Banned" : state.data === State.Unstaking ? "Leaving" : suspended.data ? "Suspended" : "Active"} hint={frozen.data ? "Stake is frozen while a dispute is open" : suspended.data ? "A fraud verdict is pending" : undefined} />
          <Stat label="Stake" value={stake.data === undefined ? null : money(stake.data, 2)} />
          <Stat label="Work in progress" value={work.data === undefined ? null : formatInt(work.data)} hint="Counts until its challenge window ends" />
          <Stat label="Session exposure" value={exposure.data === undefined ? null : money(exposure.data, 2)} hint={limit === undefined || !reg.data ? undefined : `Limit ${money(limit, 2)}, ${formatBps(Number(reg.data.maxOpenExposureBps))} of stake`} />
        </div>
      </Panel>
      <Earnings miner={me} api={api.data} />
      <Models models={[...(models.data ?? [])]} active={state.data === State.Active} />
      <Panel title="Open disputes" flush>{disputes.length ? <DisputeTable items={disputes} caption="Open disputes against you" /> : <EmptyState title="No open disputes">If someone challenges your work, it shows here with the time left to respond. The miner software answers by itself while it runs.</EmptyState>}</Panel>
      <div className="grid items-start gap-6 lg:grid-cols-2 xl:grid-cols-3">
        <StakeBox stake={stake.data ?? 0n} state={state.data} endpoint={endpoint.data ?? "—"} capacity={capacity.data?.[0] ?? 0n} withdrawableAt={api.data?.unstakeWithdrawableAt ?? null} activeWork={work.data ?? 0n} frozen={!!frozen.data} />
        {state.data === State.Active && endpoint.data !== undefined && capacity.data && <Listing endpoint={endpoint.data} capacity={capacity.data[0]} />}
        {state.data === State.Active && <Heartbeat capacity={capacity.data} api={api.data} />}
      </div>
      <p className="flex flex-wrap items-center gap-3 text-xs text-muted">Public page <AddressLink address={me} internal={`/miners/${me}`} />{api.data?.demo && <DemoBadge />}{state.data === State.Unstaking && <Chip tone="muted">Leaving</Chip>}</p>
    </div>
  );
}

export function MinerConsolePage() {
  return (
    <>
      <PageHeader title="Miner console" badges={<AuditReport />} description={minerAccounts ? "Stake from your main wallet for a miner that runs with its own key, or register the connected wallet itself as a miner." : "Register, stake, list models and withdraw fees. This page acts for the wallet you connect, which should be the miner's own key."} actions={<LinkButton href="/units" variant="secondary">Sell reserved capacity</LinkButton>} />
      <RequireWallet reason="Connect the wallet that holds the miner's stake.">{minerAccounts && <MinerAccountsSection />}<Console /></RequireWallet>
    </>
  );
}
