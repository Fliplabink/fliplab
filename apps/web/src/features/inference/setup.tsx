"use client";
import { AddressLink, DemoBadge, EmptyState, ErrorState, Field, LinkButton, Panel, Select, Skeleton } from "@/components/ui";
import { formatInt, shortHash } from "@/lib/format";
import { auditText } from "@/features/miners/list";
import { Facts, money } from "@/features/shared/bits";
import type { CatalogModel, Offer, useCatalog } from "./catalog";

export function ModelPicker({ catalog, model, offer, onModel, onMiner, locked }: {
  catalog: ReturnType<typeof useCatalog>; model: CatalogModel | null; offer: Offer | null; onModel: (hash: string) => void; onMiner: (address: string) => void; locked: boolean;
}) {
  return (
    <Panel title="Model and miner" actions={offer?.miner.demo && <DemoBadge />}>
      {catalog.list === undefined ? (catalog.error ? <ErrorState error={catalog.error} title="The miners could not be loaded" onRetry={() => void catalog.refetch()} /> : <Skeleton lines={6} className="min-h-[29rem] content-start" />) /* as tall as the filled panel, so the page does not jump */
        : !catalog.list.length ? <EmptyState title="No miner is active right now" action={<LinkButton href="/miner" size="sm" variant="secondary">Run a miner</LinkButton>}>Models appear here as soon as an active miner lists one.</EmptyState>
          : (
            <div className="grid gap-4">
              <Field label="Model"><Select disabled={locked} value={model?.modelHash ?? ""} onChange={(e) => onModel(e.target.value)}>{catalog.list.map((m) => <option key={m.modelHash} value={m.modelHash}>{m.modelId}{m.demoOnly ? " (demo)" : ""}</option>)}</Select></Field>
              {model && offer && (
                <>
                  <Field label="Miner" hint={locked ? "Fixed until you are done with this request" : undefined}><Select disabled={locked} value={offer.miner.address} onChange={(e) => onMiner(e.target.value)}>{model.offers.map((o) => <option key={o.miner.address} value={o.miner.address}>{shortHash(o.miner.address)}{o.miner.demo ? " (demo)" : ""}, {money(o.priceOut)} out{o.fresh ? "" : ", not seen lately"}</option>)}</Select></Field>
                  {!offer.fresh && <p className="text-xs text-danger">This miner has not reported in for a while. It may not answer.</p>}
                  <Facts rows={[
                    ["Input", <>{money(offer.priceIn, 6)} <span className="text-muted">per 1M tokens</span></>], ["Output", <>{money(offer.priceOut, 6)} <span className="text-muted">per 1M tokens</span></>],
                    !!model.contextLength && ["Context", `${formatInt(model.contextLength)} tokens`], ["Stake behind it", money(offer.miner.stake, 0)], ["Sampled audits", auditText(offer.miner.audits)],
                    ["Miner page", <AddressLink key="a" address={offer.miner.address} internal={`/miners/${offer.miner.address}`} copy={false} />],
                  ]} />
                </>
              )}
            </div>
          )}
    </Panel>
  );
}

/** 64 bits of a hash as blocks, so a changed root is visible at a glance. */
export function HashBlocks({ hash }: { hash: string }) {
  const bits = Array.from(hash.slice(2, 18)).flatMap((c) => [8, 4, 2, 1].map((b) => (parseInt(c, 16) & b) !== 0));
  return <span aria-hidden className="grid w-fit shrink-0 grid-cols-[repeat(16,0.375rem)] gap-px">{bits.map((on, i) => <i key={i} className={`size-1.5 ${on ? "bg-accent" : "bg-raised"}`} />)}</span>;
}

export type Pay = "channel" | "session";
export function PayChoice({ value, onChange }: { value: Pay; onChange: (p: Pay) => void }) {
  const options: { id: Pay; title: string; body: string }[] = [
    { id: "channel", title: "Open a channel", body: "One deposit, many turns. You pay per turn and get the rest back." },
    { id: "session", title: "Buy one answer", body: "A flat fee in escrow for a single turn. Refunded if no miner takes it." },
  ];
  return (
    <fieldset className="grid gap-3 sm:grid-cols-2">
      <legend className="sr-only">How to pay</legend>
      {options.map((o) => (
        <label key={o.id} className={`cursor-pointer border p-4 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent ${value === o.id ? "border-accent" : "border-line-strong hover:border-fg"}`}>
          <span className="flex items-center gap-3 text-sm font-bold"><input type="radio" name="pay" className="accent-accent" checked={value === o.id} onChange={() => onChange(o.id)} />{o.title}</span>
          <span className="mt-1.5 block text-xs text-muted">{o.body}</span>
        </label>
      ))}
    </fieldset>
  );
}
