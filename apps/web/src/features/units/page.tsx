"use client";
import { useMemo, useState } from "react";
import { canonicalHash, type Hex, type MinerDetail, type UnitHolding, type UnitItem } from "@infer/protocol";
import { params } from "@infer/config";
import { AddressLink, Button, Chip, DemoBadge, EmptyState, Field, HashLink, Input, Modal, PageHeader, Panel, Select, Table, Tabs, Td, Textarea, Th, AuditReport } from "@/components/ui";
import { useApi } from "@/lib/api";
import { formatDuration, formatFlops, formatInt, formatUnix, parseAmount, shortHash } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { AmountField, Facts, Load, LoadMore, money, TextLink, TimeLeft } from "@/features/shared/bits";
import { isAddr, isHash, same, useChainNow, usePages, useRead } from "@/features/shared/chain";

const whole = (s: string) => (/^[1-9]\d{0,17}$/.test(s.trim()) ? BigInt(s.trim()) : null);
const window_ = (u: UnitItem) => `${formatUnix(u.start)} to ${formatUnix(u.end)}`;
const name = (u: UnitItem) => u.modelId ?? shortHash(u.modelHash);

function BuyModal({ item, onClose }: { item: UnitItem | null; onClose: () => void }) {
  const tx = useTx();
  const [n, setN] = useState("1");
  const units = whole(n);
  const left = item ? BigInt(item.unitsTotal) - BigInt(item.unitsSold) : 0n;
  const cost = item && units ? units * BigInt(item.pricePerUnit) : null;
  return (
    <Modal open={!!item} onClose={() => { tx.reset(); onClose(); }} title="Buy units">
      {item && (
        <RequireWallet>
          <form className="grid gap-5 text-sm" onSubmit={async (e) => { e.preventDefault(); if (units && cost && (await tx.run({ label: "Buy units", contract: "ComputeUnits", functionName: "buy", args: [BigInt(item.id), units], approve: { spender: "ComputeUnits", amount: cost } }))) onClose(); }}>
            <Facts rows={[["Model", name(item)], ["Each unit reserves", `${formatFlops(item.flopsPerHour)} per hour`], ["Usable", window_(item)], ["If the miner does not deliver", "You get the price back"], ["If fraud is proven on a delivery", `You get the price back plus the bond of ${money(item.bondPerUnit)} per unit`], ["Units you do not redeem", "Are not refunded"]]} />
            <Field label="Units" hint={`${formatInt(left)} left`} error={n && (!units || units > left) ? "Enter a whole number up to what is left." : undefined}><Input inputMode="numeric" value={n} onChange={(e) => setN(e.target.value)} /></Field>
            <p className="font-bold tnum">Total {cost === null ? "—" : money(cost)}</p>
            <div><Button type="submit" busy={tx.busy} disabled={!units || units > left}>Pay and reserve</Button></div>
            <TxStatus tx={tx} />
          </form>
        </RequireWallet>
      )}
    </Modal>
  );
}

function Market() {
  const w = useWallet();
  const now = useChainNow();
  const tx = useTx();
  const [buy, setBuy] = useState<UnitItem | null>(null);
  const q = usePages<UnitItem>("/v1/units", { refetchInterval: 8_000 });
  return (
    <Panel title="Reservations" flush>
      {tx.state.phase !== "idle" && <div className="p-4"><TxStatus tx={tx} /></div>}
      <Load q={q}>
        {(items) => items.length ? (
          <Table caption="Compute reservations" head={<><Th>Model</Th><Th>Miner</Th><Th num>Per hour</Th><Th>Usable (UTC)</Th><Th num>Price, bond per unit</Th><Th num>Left</Th><Th><span className="sr-only">Action</span></Th></>}>
            {items.map((u) => {
              const left = BigInt(u.unitsTotal) - BigInt(u.unitsSold);
              const ended = now !== null && now >= u.end;
              const own = same(u.miner, w.address);
              return (
                <tr key={u.id}>
                  <Td>{name(u)}</Td><Td><span className="grid justify-items-start gap-1.5"><AddressLink address={u.miner} internal={`/miners/${u.miner}`} copy={false} />{u.demo && <DemoBadge />}</span></Td>
                  <Td num>{formatFlops(u.flopsPerHour)}</Td><Td><span className="grid"><span>{formatUnix(u.start)}</span><span className="text-muted">to {formatUnix(u.end)}</span></span></Td>
                  <Td num><span className="grid"><span>{money(u.pricePerUnit)}</span><span className="text-muted">bond {money(u.bondPerUnit)}</span></span></Td><Td num>{formatInt(left)} of {formatInt(u.unitsTotal)}</Td>
                  <Td className="text-right">
                    {own ? (
                      <span className="inline-flex gap-2">
                        {left > 0n && !ended && <Button size="sm" variant="ghost" busy={tx.busy} onClick={() => void tx.run({ label: "Withdraw unsold units", contract: "ComputeUnits", functionName: "cancelUnsold", args: [BigInt(u.id)] })}>Withdraw unsold</Button>}
                        {ended && <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => void tx.run({ label: "Settle reservation", contract: "ComputeUnits", functionName: "settleReservation", args: [BigInt(u.id)] })}>Settle</Button>}
                      </span>
                    ) : ended ? <Chip tone="muted">Ended</Chip> : left === 0n ? <Chip tone="muted">Sold out</Chip> : <Button size="sm" aria-label={`Buy units of reservation ${u.id}`} onClick={() => setBuy(u)}>Buy</Button>}
                  </Td>
                </tr>
              );
            })}
          </Table>
        ) : <EmptyState title="Nobody is offering reserved capacity">Miners can offer it under &quot;Offer capacity&quot;. Until then, <TextLink href="/inference">pay per session or per turn</TextLink>.</EmptyState>}
      </Load>
      <LoadMore q={q} />
      <BuyModal key={buy?.id ?? "none"} item={buy} onClose={() => setBuy(null)} />
    </Panel>
  );
}

const units1155 = "ComputeUnits" as const;
function HoldingCard({ h, item, holder }: { h: UnitHolding; item: UnitItem | undefined; holder: Hex }) {
  const tx = useTx();
  const now = useChainNow();
  const [n, setN] = useState("1");
  const [request, setRequest] = useState("");
  const [to, setTo] = useState("");
  const [toN, setToN] = useState("1");
  const onChain = useRead<bigint>(units1155, "balanceOf", [holder, BigInt(h.id)]);
  const have = onChain.data ?? BigInt(h.units);
  const count = whole(n);
  const send = whole(toN);
  const live = item && now !== null && now >= item.start && now < item.end;
  return (
    <Panel title={`Reservation ${h.id}${item ? `, ${name(item)}` : ""}`} actions={item?.demo && <DemoBadge />}>
      <div className="grid gap-6">
        <Facts rows={[["You hold", `${formatInt(have)} units`], !!item && ["Miner", <AddressLink key="m" address={item.miner} internal={`/miners/${item.miner}`} />], !!item && ["Usable", window_(item)]]} />
        {have > 0n && (
          <div className="grid gap-6 lg:grid-cols-2">
            <form className="grid content-start gap-4" onSubmit={(e) => { e.preventDefault(); if (count && request.trim()) void tx.run({ label: "Redeem units", contract: units1155, functionName: "redeem", args: [BigInt(h.id), count, canonicalHash({ request: request.trim() })] }); }}>
              <h3 className="font-bold">Redeem</h3>
              <Field label="Units to redeem"><Input inputMode="numeric" value={n} onChange={(e) => setN(e.target.value)} /></Field>
              <Field label="What you are asking for" hint="Only its hash goes on-chain. Send the text to the miner yourself, then open a session or channel with it."><Textarea rows={3} value={request} onChange={(e) => setRequest(e.target.value)} /></Field>
              <div className="grid justify-items-start gap-2"><Button type="submit" size="sm" busy={tx.busy} disabled={!live || !count || count > have || !request.trim()}>Redeem</Button>{item && !live && now !== null && <p className="text-xs text-muted">{now < item.start ? "This opens when the reservation starts." : "This reservation has ended."}</p>}</div>
            </form>
            <form className="grid content-start gap-4" onSubmit={(e) => { e.preventDefault(); if (send && isAddr(to.trim())) void tx.run({ label: "Transfer units", contract: units1155, functionName: "safeTransferFrom", args: [holder, to.trim(), BigInt(h.id), send, "0x"] }); }}>
              <h3 className="font-bold">Transfer</h3>
              <Field label="Send to" error={to && !isAddr(to.trim()) ? "Enter a full 0x address." : undefined}><Input value={to} onChange={(e) => setTo(e.target.value)} placeholder="0x…" /></Field>
              <Field label="Units to send"><Input inputMode="numeric" value={toN} onChange={(e) => setToN(e.target.value)} /></Field>
              <div><Button type="submit" size="sm" variant="secondary" busy={tx.busy} disabled={!send || send > have || !isAddr(to.trim())}>Transfer</Button></div>
            </form>
          </div>
        )}
        <TxStatus tx={tx} />
        {h.redemptions.length > 0 && (
          <Table caption={`Redemptions of reservation ${h.id}`} head={<><Th>Redemption</Th><Th num>Units</Th><Th>State</Th><Th><span className="sr-only">Action</span></Th></>}>
            {h.redemptions.map((r) => {
              const late = now !== null && now > r.deliverBy;
              return (
                <tr key={r.redemptionId}>
                  <Td><HashLink hash={r.redemptionId} label="redemption id" /></Td><Td num>{formatInt(r.units)}</Td>
                  <Td>{r.state === "delivered" ? <Chip tone="ok">Delivered</Chip> : r.state === "proven" ? <Chip>Delivered, still open to dispute</Chip> : r.state === "failed" ? <Chip tone="muted">Not delivered, refunded</Chip> : late ? <Chip tone="danger">Deadline missed</Chip> : <>Due in <TimeLeft to={r.deliverBy} /></>}</Td>
                  <Td className="text-right">
                    {r.state === "open" && <span className="inline-flex gap-2">
                      <Button size="sm" variant="secondary" busy={tx.busy} onClick={() => void tx.run({ label: "Confirm delivery", contract: units1155, functionName: "confirmDelivery", args: [r.redemptionId, "0x"] })}>It was delivered</Button>
                      {late && <Button size="sm" busy={tx.busy} onClick={() => void tx.run({ label: "Claim refund", contract: units1155, functionName: "claimRefund", args: [r.redemptionId] })}>Claim refund</Button>}
                    </span>}
                  </Td>
                </tr>
              );
            })}
          </Table>
        )}
      </div>
    </Panel>
  );
}

function Holdings() {
  const me = useWallet().address!;
  const list = usePages<UnitItem>("/v1/units", { refetchInterval: 8_000 });
  const q = useApi<{ items: UnitHolding[] }>(`/v1/units/holdings/${me}`, { refetchInterval: 5_000 });
  const byId = useMemo(() => new Map((list.data ?? []).map((u) => [u.id, u])), [list.data]);
  return (
    <Load q={q}>
      {({ items }) => items.length ? <div className="grid gap-6">{items.map((h) => <HoldingCard key={h.id} h={h} item={byId.get(h.id)} holder={me} />)}</div>
        : <Panel flush><EmptyState title="You hold no units">Buy some under &quot;Browse&quot;. They can be split, passed on to another wallet, and redeemed inside their time window.</EmptyState></Panel>}
    </Load>
  );
}

function ProveForm() {
  const tx = useTx();
  const [redemption, setRedemption] = useState("");
  const [work, setWork] = useState("");
  const ok = isHash(redemption.trim()) && isHash(work.trim());
  return (
    <Panel title="Prove a delivery">
      <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (ok) void tx.run({ label: "Prove delivery", contract: units1155, functionName: "proveDelivery", args: [redemption.trim(), work.trim()] }); }}>
        <p className="text-sm text-muted">Use a session that the holder posted with the redeemed request. It has to cover the compute of the units. Submit it within {formatDuration(params.units.deliveryGrace)} of the redemption: after that the holder can be refunded. You are paid once the session can no longer be disputed.</p>
        <Field label="Redemption id"><Input value={redemption} onChange={(e) => setRedemption(e.target.value)} placeholder="0x…" /></Field>
        <Field label="Session id"><Input value={work} onChange={(e) => setWork(e.target.value)} placeholder="0x…" /></Field>
        <div><Button type="submit" size="sm" busy={tx.busy} disabled={!ok}>Submit</Button></div>
        <TxStatus tx={tx} />
      </form>
    </Panel>
  );
}

const flopScale = { T: 10n ** 12n, P: 10n ** 15n, E: 10n ** 18n } as const;
function Offer() {
  const me = useWallet().address!;
  const now = useChainNow();
  const tx = useTx();
  const miner = useApi<MinerDetail>(`/v1/miners/${me}`);
  const active = useRead<boolean>("MinerRegistry", "isActiveMiner", [me]);
  const models = useRead<readonly { modelHash: Hex; modelId: string }[]>("MinerRegistry", "modelsOf", [me]);
  const [f, setF] = useState({ model: "", flops: "1", scale: "P" as keyof typeof flopScale, startIn: "0", hours: "24", price: "", bond: "", units: "1" });
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const model = (f.model || models.data?.[0]?.modelHash) as Hex | undefined;
  const flops = whole(f.flops);
  const price = parseAmount(f.price);
  const bond = parseAmount(f.bond);
  const units = whole(f.units);
  const length = whole(f.hours);
  const delay = /^\d{1,5}$/.test(f.startIn) ? Number(f.startIn) : null;
  const tooLong = length !== null && Number(length) * 3600 > params.units.maxDuration;
  const ready = model && flops && price && bond && units && length && !tooLong && delay !== null && now !== null;
  if (active.data === false) return <Panel flush><EmptyState title="Only active miners can offer capacity">Register and list a model in the <TextLink href="/miner">miner console</TextLink> first.</EmptyState></Panel>;
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <Panel title="Offer reserved capacity" actions={miner.data?.demo && <DemoBadge />}>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready) return;
            const start = BigInt(now! + 120 + delay! * 3600); // the contract refuses a start in the past, so leave time to be mined
            void tx.run({ label: "Create reservation", contract: units1155, functionName: "createReservation", args: [model, flops * flopScale[f.scale], start, start + length * 3600n, price, bond, units], approve: { spender: units1155, amount: bond * units } });
          }}
        >
          <Field label="Model"><Select value={model ?? ""} onChange={(e) => set({ model: e.target.value })}>{(models.data ?? []).map((m) => <option key={m.modelHash} value={m.modelHash}>{m.modelId}</option>)}</Select></Field>
          <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-3">
            <Field label="Compute per unit, per hour"><Input inputMode="numeric" value={f.flops} onChange={(e) => set({ flops: e.target.value })} /></Field>
            <Field label="Scale"><Select value={f.scale} onChange={(e) => set({ scale: e.target.value as keyof typeof flopScale })}><option value="T">TFLOPs</option><option value="P">PFLOPs</option><option value="E">EFLOPs</option></Select></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Starts in (hours)"><Input inputMode="numeric" value={f.startIn} onChange={(e) => set({ startIn: e.target.value.trim() })} /></Field>
            <Field label="Lasts (hours)" error={tooLong ? `At most ${params.units.maxDuration / 3600} hours.` : undefined}><Input inputMode="numeric" value={f.hours} onChange={(e) => set({ hours: e.target.value })} /></Field>
            <AmountField label="Price per unit" value={f.price} onChange={(v) => set({ price: v })} />
            <AmountField label="Your bond per unit" value={f.bond} onChange={(v) => set({ bond: v })} />
            <Field label="Units"><Input inputMode="numeric" value={f.units} onChange={(e) => set({ units: e.target.value })} /></Field>
          </div>
          <p className="text-sm">You lock <span className="font-bold tnum">{bond && units ? money(bond * units) : "—"}</span> as bond. If you deliver nothing within {formatDuration(params.units.deliveryGrace)} of a redemption (default setting), the buyer gets its price back and you get the bond back. If fraud is proven on a delivery, the buyer takes both.</p>
          <div><Button type="submit" busy={tx.busy} disabled={!ready}>Lock bond and offer</Button></div>
          <TxStatus tx={tx} />
        </form>
      </Panel>
      <ProveForm />
    </div>
  );
}

export function UnitsPage() {
  return (
    <>
      <PageHeader title="Compute units" badges={<AuditReport />} description="Prepaid capacity on one miner, for one model, for up to 30 days. If the miner does not deliver, you get the price back. Its bond goes to you only when fraud is proven. No protocol fee." />
      <Tabs label="Compute units" items={[
        { id: "browse", label: "Browse", content: <Market /> },
        { id: "mine", label: "Your units", content: <RequireWallet reason="Connect a wallet to see the units it holds."><Holdings /></RequireWallet> },
        { id: "offer", label: "Offer capacity", content: <RequireWallet reason="Connect the miner's wallet."><Offer /></RequireWallet> },
      ]} />
    </>
  );
}
