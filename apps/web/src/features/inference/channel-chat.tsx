"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { parseEventLogs, type Abi } from "viem";
import { ZERO_HASH, type Hex, type WorkDetail } from "@infer/protocol";
import { ChannelSession, TurnRefusedError, type ChannelRecord, type ChatRequest } from "@infer/sdk";
import { AddressLink, Button, Chip, Copyable, DemoBadge, Field, HashLink, Input, Panel, ProofChip, Select, Textarea, TxLink } from "@/components/ui";
import { gatewayUrl, useApi } from "@/lib/api";
import { chain } from "@/lib/chain";
import { getContracts } from "@/lib/deployment";
import { explainError } from "@/lib/errors";
import { formatInt, parseAmount, shortHash } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { AmountField, Facts, money, TextLink, TimeLeft } from "@/features/shared/bits";
import { same, useChainNow } from "@/features/shared/chain";
import { CloseChannel } from "@/features/work/close-channel";
import type { CatalogModel, Offer } from "./catalog";
import { channelStore, openSession, type Identity } from "./identity";
import { HashBlocks } from "./setup";
import { useKeyState } from "./session-key";

export type TurnInfo = { index: number; cost: string; inputTokens: number; outputTokens: number; root: Hex; leaf: Hex };
export type Message = { role: "user" | "assistant" | "system"; content: string; turn?: TurnInfo };
export type Settings = { maxTokens: number; temperature: string; system: string };
export const defaultSettings: Settings = { maxTokens: 256, temperature: "0", system: "" };

const chatKey = (id: Hex) => `infer.chat.${id.toLowerCase()}`;
const readChat = (id: Hex): Message[] => {
  try {
    return JSON.parse(sessionStorage.getItem(chatKey(id)) ?? "[]") as Message[];
  } catch {
    return [];
  }
};
export const hasChat = (id: Hex) => typeof sessionStorage !== "undefined" && sessionStorage.getItem(chatKey(id)) !== null;

export function toRequest(messages: Message[], s: Settings): ChatRequest {
  return { messages: [...(s.system.trim() ? [{ role: "system", content: s.system.trim() }] : []), ...messages.map(({ role, content }) => ({ role, content }))], max_tokens: s.maxTokens, temperature: s.temperature, seed: 0, stream: true };
}

/** One open channel and its conversation. The conversation stays in this tab; the store only has hashes and signatures. */
export function useChannel(identity: Identity | null) {
  const [session, setSession] = useState<ChannelSession | null>(null);
  const [record, setRecord] = useState<ChannelRecord | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [partial, setPartial] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; refused?: boolean } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const load = useCallback((s: ChannelSession) => { setSession(s); setRecord({ ...s.info }); setMessages(readChat(s.id)); setNotice(null); }, []);
  const resume = useCallback(async (id: Hex) => {
    if (!identity) return;
    try {
      load(await openSession(identity, id));
    } catch (e) {
      setNotice({ text: explainError(e) });
    }
  }, [identity, load]);
  const leave = useCallback(() => { abort.current?.abort(); setSession(null); setRecord(null); setMessages([]); setNotice(null); }, []);
  /** Returns true when the turn was served, checked and signed. */
  const run = useCallback(async (request: ChatRequest, shown: Message[]): Promise<boolean> => {
    if (!session) return false;
    const c = (abort.current = new AbortController());
    setNotice(null); setPartial("");
    try {
      const out = await session.turn(request, { signal: c.signal, onChunk: (x) => setPartial((p) => (p ?? "") + (x.choices?.[0]?.delta?.content ?? "")) });
      const e = out.turn.entry;
      const next: Message[] = [...shown, {
        role: "assistant", content: out.content,
        turn: { index: Number(e.turnIndex), cost: out.turn.cost.toString(), inputTokens: Number(e.inputTokens), outputTokens: Number(e.outputTokens), root: out.turn.root, leaf: out.turn.leaf },
      }];
      setMessages(next); setRecord({ ...session.info });
      sessionStorage.setItem(chatKey(session.id), JSON.stringify(next));
      if (!out.stateDelivered) setNotice({ text: "The turn is signed, but the miner did not confirm the signature yet. It is sent again with your next turn." });
      return true;
    } catch (e) {
      setNotice({ text: explainError(e), refused: e instanceof TurnRefusedError });
      return false;
    } finally {
      setPartial(null); abort.current = null;
    }
  }, [session]);
  return { session, record, messages, partial, notice, busy: partial !== null, load, resume, leave, run, refreshRecord: () => session && setRecord({ ...session.info }), stop: () => abort.current?.abort() };
}
export type Channel = ReturnType<typeof useChannel>;

const lengths = [["6", "6 hours"], ["24", "1 day"], ["168", "7 days"], ["720", "30 days"]] as const;
export function OpenChannel({ identity, model, offer, channel }: { identity: Identity; model: CatalogModel; offer: Offer; channel: Channel }) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const key = useKeyState(identity.kind === "key" ? identity : null);
  const [deposit, setDeposit] = useState("");
  const [hours, setHours] = useState("24");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const amount = parseAmount(deposit);
  const byKey = identity.kind === "key";
  const limit = byKey ? key.remaining : w.tokenBalance;
  const keyReady = !byKey || (key.active && !!key.gas);
  const ready = amount && now !== null && keyReady && (limit === undefined || amount <= limit);
  const open = async () => {
    if (!ready) return;
    setError(null);
    // Leave a margin below the longest period the contract allows, and below the key's own end.
    let expiry = now! + Math.min(Number(hours) * 3600, 30 * 86_400 - 600);
    if (byKey) expiry = Math.min(expiry, key.expiry);
    const store = channelStore();
    const o = { client: identity.client, signer: identity.signer, store };
    const endpoint = gatewayUrl || offer.miner.endpoint;
    if (byKey) {
      setBusy(true);
      try {
        channel.load(await ChannelSession.open(o, { miner: offer.miner.address, modelId: model.modelId, deposit: amount, expiry: BigInt(expiry), owner: identity.owner!, endpoint }));
        void w.refresh();
      } catch (e) {
        setError(explainError(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    const done = await tx.run({ label: "Open channel", contract: "ComputeChannel", functionName: "openChannel", args: [offer.miner.address, model.modelHash, amount, BigInt(expiry)], approve: { spender: "ComputeChannel", amount } });
    if (!done) return;
    const logs = parseEventLogs({ abi: getContracts()!.ComputeChannel.abi as Abi, logs: done.receipt.logs, eventName: "ChannelOpened" }) as unknown as { args: { channelId: Hex } }[];
    const channelId = logs[0]?.args.channelId ?? (done.result as Hex);
    await store.put({
      version: 1, chainId: chain.id, channelId, agent: identity.address, signer: identity.address, miner: offer.miner.address, modelHash: model.modelHash, modelId: model.modelId, endpoint,
      priceInPerM: offer.priceIn.toString(), priceOutPerM: offer.priceOut.toString(), deposit: amount.toString(), expiry, viaVault: false, leaves: [], fingerprintHashes: [], inputTokens: 0, outputTokens: 0,
      state: { channelId, nonce: "0", cumulativeAmount: "0", transcriptRoot: ZERO_HASH, turnCount: 0 }, stateSignature: null, authNonce: "0", closed: false, openedAt: Math.floor(Date.now() / 1000),
    });
    await channel.resume(channelId);
  };
  return (
    <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void open(); }}>
      <div className="grid gap-4 sm:grid-cols-2">
        <AmountField label="Deposit" value={deposit} onChange={setDeposit} max={limit} maxLabel={byKey ? "Key limit" : "Balance"} />
        <Field label="Keep it open for" hint={byKey ? "Ends with the session key at the latest" : undefined}><Select value={hours} onChange={(e) => setHours(e.target.value)}>{lengths.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
      </div>
      <p className="text-xs text-muted">What you do not spend comes back when the channel closes. {amount && offer.priceOut > 0n ? `This deposit covers about ${formatInt((amount * 1_000_000n) / offer.priceOut)} output tokens at the listed price.` : ""}</p>
      <div className="grid justify-items-start gap-2">
        <Button type="submit" busy={tx.busy || busy} disabled={!ready}>Open channel</Button>
        {!keyReady && <p className="text-xs text-muted">Finish setting up the session key first.</p>}
      </div>
      {busy && <p role="status" className="text-sm">The session key is opening the channel on-chain.</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <TxStatus tx={tx} />
    </form>
  );
}

/** Channels this browser can continue with the current signer. */
export function OpenChannels({ identity, onPick }: { identity: Identity; onPick: (id: Hex) => void }) {
  const now = useChainNow();
  const [list, setList] = useState<ChannelRecord[]>([]);
  useEffect(() => { void channelStore().list().then((all) => setList(all.filter((r) => r.chainId === chain.id && !r.closed && same(r.signer, identity.address)).sort((a, b) => b.openedAt - a.openedAt))); }, [identity.address]);
  const live = list.filter((r) => now === null || r.expiry > now);
  if (!live.length) return null;
  return (
    <Panel title="Your open channels" flush>
      <ul>
        {live.map((r) => (
          <li key={r.channelId} className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 text-sm last:border-0 sm:px-5">
            <span className="grid gap-0.5"><span>{r.modelId}</span><span className="text-xs text-muted tnum">{money(r.state.cumulativeAmount)} of {money(r.deposit)} spent, {r.state.turnCount} turn{r.state.turnCount === 1 ? "" : "s"}, {shortHash(r.channelId)}</span></span>
            <Button size="sm" variant="secondary" aria-label={`Continue channel ${shortHash(r.channelId)}`} onClick={() => onPick(r.channelId)}>Continue</Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function ChannelMeter({ channel, demo }: { channel: Channel; demo: boolean }) {
  const { record: r, session } = channel;
  const w = useWallet();
  const [add, setAdd] = useState("");
  const [state, setState] = useState<{ busy: boolean; error: string | null; hash: Hex | null }>({ busy: false, error: null, hash: null });
  if (!r || !session) return null;
  const spent = BigInt(r.state.cumulativeAmount);
  const deposit = BigInt(r.deposit);
  const amount = parseAmount(add);
  return (
    <Panel title="Channel" actions={demo && <DemoBadge />}>
      <div className="grid gap-5 text-sm">
        <div>
          <div className="mb-2 flex justify-between gap-4 tnum"><span>{money(spent)} spent</span><span className="text-muted">{money(deposit - spent)} left</span></div>
          <div role="meter" aria-label="Deposit spent" aria-valuemin={0} aria-valuemax={100} aria-valuenow={deposit > 0n ? Number((spent * 100n) / deposit) : 0} className="h-3 bg-raised"><div className="h-3 bg-accent" style={{ width: `${deposit > 0n ? Number((spent * 10_000n) / deposit) / 100 : 0}%` }} /></div>
        </div>
        <Facts rows={[
          ["Channel", <HashLink key="c" hash={r.channelId} href={`/sessions/${r.channelId}`} label="channel id" />], ["Miner", <AddressLink key="m" address={r.miner} internal={`/miners/${r.miner}`} />],
          ["Signed by", same(r.signer, r.agent) ? "Your wallet" : "Session key"], ["Turns", String(r.state.turnCount)], r.closed ? null : ["Open for", <TimeLeft key="t" to={r.expiry} done="no longer" />],
        ]} />
        {r.state.turnCount > 0 && (
          <div className="grid gap-2">
            <p className="text-muted">Transcript root after {r.state.turnCount} turn{r.state.turnCount === 1 ? "" : "s"}</p>
            <div className="flex items-center gap-4"><HashBlocks hash={r.state.transcriptRoot} /><Copyable value={r.state.transcriptRoot} display={shortHash(r.state.transcriptRoot, 8, 6)} label="transcript root" /></div>
          </div>
        )}
        {!r.closed && (
          <>
            <details>
              <summary className="cursor-pointer underline underline-offset-4">Add to the deposit</summary>
              <form className="mt-3 grid gap-3" onSubmit={async (e) => {
                e.preventDefault();
                if (!amount) return;
                setState({ busy: true, error: null, hash: null });
                try {
                  const t = await session.topUp(amount);
                  setState({ busy: false, error: null, hash: t.hash }); setAdd(""); channel.refreshRecord(); void w.refresh();
                } catch (x) {
                  setState({ busy: false, error: explainError(x), hash: null });
                }
              }}>
                <AmountField label="Amount" value={add} onChange={setAdd} max={r.viaVault ? undefined : w.tokenBalance} />
                <div><Button type="submit" size="sm" variant="secondary" busy={state.busy} disabled={!amount}>Add</Button></div>
                {state.error && <p role="alert" className="text-danger">{state.error}</p>}
                {state.hash && <p role="status">Added. <TxLink hash={state.hash} /></p>}
              </form>
            </details>
            <div className="border-t border-line pt-4"><CloseChannel id={r.channelId} signer={r.signer} onClosed={(o) => { if (o.status !== "Closing") void channel.resume(r.channelId); }} /></div>
          </>
        )}
        {r.closed && <div className="grid justify-items-start gap-3 border-t border-line pt-4"><p>This channel is closed.</p><div className="flex flex-wrap gap-3"><Button size="sm" onClick={channel.leave}>Start another</Button></div></div>}
      </div>
    </Panel>
  );
}

function TurnFoot({ turn, work, id }: { turn: TurnInfo; work: WorkDetail | undefined; id: Hex }) {
  const recorded = !!work?.proof;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
      {recorded ? <ProofChip status={work!.proofStatus} challengeDeadline={work!.challengeDeadline} /> : <Chip tone="muted" title="You checked the hashes and prices of this turn and signed it. It goes on-chain when the channel closes.">Signed, not on-chain yet</Chip>}
      <span className="tnum">{money(turn.cost, 8)}</span><span className="tnum">{formatInt(turn.inputTokens)} in, {formatInt(turn.outputTokens)} out</span>
      <span className="inline-flex items-center gap-1">Root <Copyable value={turn.root} display={shortHash(turn.root)} label={`transcript root after turn ${turn.index}`} /></span>
      {recorded && <TextLink href={`/disputes?work=${id}&turn=${turn.index}`}>Dispute this turn</TextLink>}
    </div>
  );
}

export function Bubble({ m, foot, live }: { m: Message; foot?: React.ReactNode; live?: boolean }) {
  return (
    <li className={m.role === "user" ? "border-l-2 border-line-strong pl-4" : "border-l-2 border-accent pl-4"}>
      <p className="mb-1 text-xs text-muted">{m.role === "user" ? "You" : "Model"}</p>
      <p className="text-sm break-words whitespace-pre-wrap">{m.content}{live && <span aria-hidden className="ml-1 inline-block h-4 w-2 translate-y-0.5 animate-block bg-accent" />}</p>
      {foot && <div className="mt-3">{foot}</div>}
    </li>
  );
}

export function SettingsFields({ value, onChange }: { value: Settings; onChange: (s: Settings) => void }) {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-muted underline underline-offset-4 hover:text-fg">Answer length, temperature, instructions</summary>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field label="Longest answer (tokens)" hint="Your deposit or fee has to cover this much"><Input type="number" min={1} max={32768} value={value.maxTokens} onChange={(e) => onChange({ ...value, maxTokens: Math.max(1, Math.min(32768, Math.trunc(Number(e.target.value)) || 1)) })} /></Field>
        <Field label="Temperature" hint="0 gives the same answer each time"><Select value={value.temperature} onChange={(e) => onChange({ ...value, temperature: e.target.value })}>{["0", "0.3", "0.7", "1"].map((t) => <option key={t}>{t}</option>)}</Select></Field>
        <Field label="Instructions for the model" className="sm:col-span-2"><Textarea rows={2} value={value.system} onChange={(e) => onChange({ ...value, system: e.target.value })} /></Field>
      </div>
    </details>
  );
}

export function Chat({ channel, settings, onSettings }: { channel: Channel; settings: Settings; onSettings: (s: Settings) => void }) {
  const { record, session, messages, partial, notice, busy } = channel;
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const work = useApi<WorkDetail>(record ? `/v1/channels/${record.channelId}` : null, { refetchInterval: 5_000 });
  useEffect(() => { if (busy || messages.length) end.current?.scrollIntoView({ block: "nearest" }); }, [messages.length, partial, busy]);
  if (!record || !session) return null;
  const shown: Message[] = sent !== null ? [...messages, { role: "user", content: sent }] : messages;
  const draft = toRequest([...messages, { role: "user", content: text || "x" }], settings);
  const cost = session.estimateCost(draft);
  const short = cost > session.available;
  const chainClosed = work.data && work.data.status !== "Open";
  const send = async () => {
    const content = text.trim();
    if (!content || busy || short) return;
    const next: Message[] = [...messages, { role: "user", content }];
    setSent(content); setText("");
    const ok = await channel.run(toRequest(next, settings), next);
    setSent(null);
    if (!ok) setText(content); // nothing was signed, so the text goes back for another try
  };
  return (
    <Panel title={record.modelId}>
      <div className="grid gap-6">
        <div role="log" aria-label="Conversation" aria-live="polite" aria-busy={busy} tabIndex={0} className="max-h-[60vh] min-h-48 overflow-y-auto pr-1">
          {!shown.length && <p className="max-w-prose text-sm text-muted">{record.state.turnCount > 0 && !hasChat(record.channelId) ? "This channel has earlier turns, but their text was only kept in the tab where you wrote them. You can go on, and the model will not see what came before." : "The channel is open. Write something below. Your text goes to the miner. The chain only gets hashes."}</p>}
          <ol className="grid gap-7">
            {shown.map((m, i) => <Bubble key={i} m={m} foot={m.turn && <TurnFoot turn={m.turn} work={work.data} id={record.channelId} />} />)}
            {busy && <Bubble m={{ role: "assistant", content: partial ?? "" }} live />}
          </ol>
          <div ref={end} />
        </div>
        {notice && <div role="alert" className="border border-danger p-4 text-sm"><p className="font-bold">{notice.refused ? "Turn refused, nothing signed" : "Something to know"}</p><p className="mt-1">{notice.text}</p></div>}
        {record.closed || chainClosed ? (
          <p className="text-sm">This channel is {work.data?.status === "Closing" ? "closing" : "closed"}. <TextLink href={`/sessions/${record.channelId}`}>See the proof and the payment</TextLink></p>
        ) : (
          <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <Field label="Your message" hint="Enter sends, Shift and Enter makes a new line"><Textarea rows={3} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} /></Field>
            <div className="flex flex-wrap items-center gap-4">
              <Button type="submit" busy={busy} disabled={!text.trim() || short}>Send</Button>
              {busy && <Button variant="ghost" onClick={channel.stop}>Stop</Button>}
              <p className="text-xs text-muted tnum">{short ? <span className="text-danger">A full-length answer could cost {money(cost, 8)}, more than what is left. Add to the deposit or ask for a shorter answer.</span> : <>At most about {money(cost, 8)} for this turn</>}</p>
            </div>
            <SettingsFields value={settings} onChange={onSettings} />
          </form>
        )}
      </div>
    </Panel>
  );
}
