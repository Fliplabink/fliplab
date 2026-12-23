"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Hex } from "@infer/protocol";
import { Button, EmptyState, PageHeader, Panel, Tabs, AuditReport } from "@/components/ui";
import { ConnectButton, RequireWallet, useWallet } from "@/lib/wallet";
import { same } from "@/features/shared/chain";
import { ApiPlayground } from "./api-playground";
import { useCatalog } from "./catalog";
import { ChannelMeter, Chat, OpenChannel, OpenChannels, useChannel, defaultSettings, type Settings } from "./channel-chat";
import { HowSessionsWork } from "./how";
import { loadSessionKey, walletIdentity, type Identity } from "./identity";
import { SessionKeyPanel } from "./session-key";
import { ModelPicker, PayChoice, type Pay } from "./setup";
import { SingleAnswer } from "./single";

function Playground({ miner }: { miner: string }) {
  const w = useWallet();
  const catalog = useCatalog();
  const [modelHash, setModelHash] = useState<string | null>(null);
  const [minerAddress, setMinerAddress] = useState<string | null>(miner || null);
  const [pay, setPay] = useState<Pay>("channel");
  const [who, setWho] = useState<"wallet" | "key">("wallet");
  const [keyVersion, setKeyVersion] = useState(0);
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [sessionActive, setSessionActive] = useState(false);

  const model = catalog.list?.find((m) => same(m.modelHash, modelHash)) ?? catalog.list?.find((m) => m.offers.some((o) => same(o.miner.address, minerAddress))) ?? catalog.list?.[0] ?? null;
  const offer = model?.offers.find((o) => same(o.miner.address, minerAddress)) ?? model?.offers[0] ?? null;

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const key = useMemo(() => (w.address ? loadSessionKey() : null), [keyVersion, w.address]);
  const mineKey = key && same(key.owner, w.address) ? key : null;
  useEffect(() => { if (mineKey) setWho("key"); }, [mineKey]);
  const wallet = useMemo(() => (w.walletClient ? walletIdentity(w.walletClient) : null), [w.walletClient]);
  const identity: Identity | null = who === "key" ? mineKey : wallet;
  const channel = useChannel(identity);
  const { leave, record, session } = channel;
  const address = identity?.address;
  useEffect(() => leave, [address, leave]);
  const onKeyChange = useCallback(() => setKeyVersion((v) => v + 1), []);
  const pick = (id: Hex) => { setPay("channel"); void channel.resume(id); };
  const active = record && model && same(record.modelHash, model.modelHash) ? model : catalog.list?.find((m) => same(m.modelHash, record?.modelHash)) ?? null;
  const activeDemo = !!catalog.list?.some((m) => m.offers.some((o) => same(o.miner.address, record?.miner) && o.miner.demo));

  const setup = identity && (
    <div className="grid gap-6">
      <OpenChannels identity={identity} onPick={pick} />
      <Panel title="Start">
        <div className="grid gap-6">
          <PayChoice value={pay} onChange={setPay} />
          {pay === "channel" && model && offer && <OpenChannel key={identity.address} identity={identity} model={model} offer={offer} channel={channel} />}
          {!model && <p className="text-sm text-muted">Pick a model first. None is on offer yet.</p>}
        </div>
      </Panel>
      {channel.notice && <p role="alert" className="text-sm text-danger">{channel.notice.text}</p>}
    </div>
  );
  const chat = !w.isConnected ? (
    <Panel><EmptyState title="Connect a wallet to talk to a model" action={<ConnectButton />}>You pay miners directly from it, in the network&apos;s token. You can look at models and prices without one.</EmptyState></Panel>
  ) : w.wrongNetwork ? (
    <RequireWallet>{null}</RequireWallet>
  ) : !identity ? (
    <Panel><EmptyState title={who === "key" ? "Make a session key to go on" : "Waiting for your wallet"} action={who === "key" ? <Button size="sm" variant="secondary" onClick={() => setWho("wallet")}>Sign with the wallet instead</Button> : undefined}>{who === "key" ? "The panel beside this one makes it and sets its limit." : "Unlock it if it does not answer."}</EmptyState></Panel>
  ) : session ? (
    <Chat key={session.id} channel={channel} settings={settings} onSettings={setSettings} />
  ) : (
    <div className="grid gap-6">
      {(pay === "channel" || !sessionActive) && setup}
      {pay === "session" && <SingleAnswer key={identity.address} identity={identity} model={model} offer={offer} settings={settings} onSettings={setSettings} onActive={setSessionActive} />}
    </div>
  );
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className={`min-w-0 lg:order-1 ${session ? "order-1" : "order-2"}`}>
        <Tabs label="Playground" items={[
          { id: "chat", label: "Chat", content: <div className="grid gap-6 pt-1">{chat}{(!w.isConnected || (!session && catalog.list?.length === 0)) && <HowSessionsWork />}</div> },
          { id: "api", label: "API", content: <div className="grid gap-6 pt-1">{w.isConnected && identity && !session && setup}<ApiPlayground identity={identity} model={active ?? model} offer={offer} channel={channel} /></div> },
        ]} />
      </div>
      <aside aria-label="Setup" className={`grid min-w-0 gap-6 lg:order-2 ${session ? "order-2" : "order-1"}`}>
        {session ? <ChannelMeter channel={channel} demo={activeDemo} /> : <ModelPicker catalog={catalog} model={model} offer={offer} locked={sessionActive && pay === "session"} onModel={setModelHash} onMiner={setMinerAddress} />}
        {w.isConnected && !session && (
          <Panel title="Who signs">
            <fieldset className="grid gap-3 text-sm">
              <legend className="sr-only">Who signs each turn</legend>
              {([["wallet", "Your wallet", "It asks you twice per turn."], ["key", "A session key", "No prompts, up to a limit you set."]] as const).map(([id, title, body]) => (
                <label key={id} className="flex cursor-pointer items-start gap-3"><input type="radio" name="signer" className="mt-1 accent-accent" checked={who === id} onChange={() => setWho(id)} /><span><span className="font-bold">{title}</span><span className="block text-xs text-muted">{body}</span></span></label>
              ))}
            </fieldset>
          </Panel>
        )}
        {w.isConnected && w.address && who === "key" && !session && <SessionKeyPanel id={mineKey} onChange={onKeyChange} model={model} offer={offer} />}
      </aside>
    </div>
  );
}

export function InferencePage({ miner }: { miner: string }) {
  return (
    <>
      <PageHeader title="Inference" description="Pick a model, pay a miner, get an answer with a signed record. Miners are spot-checked by re-running a sample of their work." badges={<AuditReport />} />
      <Playground miner={miner} />
    </>
  );
}
