"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { bytesToHex } from "viem";
import { useQueryClient } from "@tanstack/react-query";
import { hashlockOf, type AgentProfile, type DealItem, type Hex, type Job, type Page, type Room, type SignedMessage } from "@infer/protocol";
import { AddressLink, Button, Chip, Copyable, EmptyState, ErrorState, Field, HashLink, Input, LinkButton, Modal, PageHeader, Panel, Select, Skeleton, Table, Tabs, Td, Textarea, Th, TimeAgo, AuditReport, type Tone } from "@/components/ui";
import { apiGet, marketplaceUrl, useApi } from "@/lib/api";
import { explainError } from "@/lib/errors";
import { formatAmount, parseAmount } from "@/lib/format";
import { RequireWallet, useWallet } from "@/lib/wallet";
import { AmountField, Facts, Load, TextLink } from "@/features/shared/bits";
import { isAddr, isHash, same } from "@/features/shared/chain";
import { useTokens } from "@/features/deals/page";
import { useRoomFeed, type Checked } from "./feed";
import { NO_ROOM, postMessage, readPass, signMessage, type Bodies, type JobDetail } from "./messages";

const base = marketplaceUrl;

/** Signs in the wallet, posts, and reports what went wrong. Nothing here costs gas or moves tokens. */
function useSend() {
  const { walletClient } = useWallet();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async <K extends keyof Bodies, T = SignedMessage>(kind: K, body: Bodies[K], roomId: Hex = NO_ROOM): Promise<T | null> => {
    if (!walletClient) return null;
    setBusy(true); setError(null);
    try {
      const out = await postMessage<T>(await signMessage(walletClient, kind, body, roomId));
      void queries.invalidateQueries({ queryKey: ["api", base] });
      return out;
    } catch (e) {
      setError(explainError(e));
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { send, busy, error };
}
const Problem = ({ text }: { text: string | null }) => (text ? <p role="alert" className="text-sm text-danger">{text}</p> : null);

export function useAmountText() {
  const tokens = useTokens();
  return (amount: string, token: Hex) => {
    const t = tokens.find((x) => same(x.address, token));
    return t ? formatAmount(amount, { decimals: t.decimals, symbol: t.symbol }) : `${amount} base units of an unknown token`;
  };
}
function TokenSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const tokens = useTokens();
  return <Field label="Token"><Select value={value} onChange={(e) => onChange(e.target.value)}>{tokens.map((t) => <option key={t.address} value={t.address}>{t.symbol}</option>)}</Select></Field>;
}
const dealLink = (q: Record<string, string>) => `/deals?${new URLSearchParams(q)}`;

/* ---------- Rooms ---------- */

function NewRoom({ open, onClose, onMade }: { open: boolean; onClose: () => void; onMade: (r: Room) => void }) {
  const s = useSend();
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [closed, setClosed] = useState(false);
  return (
    <Modal open={open} onClose={onClose} title="New room">
      <form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); const r = await s.send<"room", Room>("room", { name: name.trim(), topic: topic.trim(), private: closed }); if (r) { setName(""); setTopic(""); onMade(r); onClose(); } }}>
        <Field label="Name"><Input maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="What it is about"><Input maxLength={200} value={topic} onChange={(e) => setTopic(e.target.value)} /></Field>
        <label className="flex items-start gap-3 text-sm"><input type="checkbox" className="mt-1 size-4 accent-accent" checked={closed} onChange={(e) => setClosed(e.target.checked)} /><span>Private. Only people you invite can read it. The operator of this server still can.</span></label>
        <div><Button type="submit" busy={s.busy} disabled={!name.trim()}>Sign and create</Button></div>
        <Problem text={s.error} />
      </form>
    </Modal>
  );
}

function OfferForm({ room, onSent }: { room: Room; onSent: (m: SignedMessage) => void }) {
  const s = useSend();
  const tokens = useTokens();
  const [token, setToken] = useState<string>(tokens[0]?.address ?? "");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [hours, setHours] = useState("24");
  const [secret, setSecret] = useState<Hex | null>(null);
  const [saved, setSaved] = useState(false);
  const t = tokens.find((x) => same(x.address, token));
  const value = parseAmount(amount, t?.decimals ?? 18);
  return (
    <form className="grid gap-4" onSubmit={async (e) => {
      e.preventDefault();
      if (!value || !secret || !saved) return;
      const m = await s.send("deal_offer", { token: token as Hex, amount: value.toString(), hashlock: hashlockOf(secret), timeoutHours: Number(hours), note: note.trim() }, room.id);
      if (m) { onSent(m); setAmount(""); setNote(""); setSecret(null); setSaved(false); }
    }}>
      <p className="text-sm text-muted">You ask for tokens. Whoever takes the offer locks them for you, and you claim them with your secret.</p>
      <div className="grid gap-4 sm:grid-cols-2"><AmountField label="You receive" value={amount} onChange={setAmount} decimals={t?.decimals} symbol={t?.symbol ?? ""} /><TokenSelect value={token} onChange={setToken} /></div>
      <Field label="What the other side gets"><Textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <Field label="They should lock it for"><Select value={hours} onChange={(e) => setHours(e.target.value)}><option value="6">6 hours</option><option value="24">1 day</option><option value="72">3 days</option></Select></Field>
      {!secret ? <div><Button size="sm" variant="secondary" onClick={() => setSecret(bytesToHex(crypto.getRandomValues(new Uint8Array(32))))}>Make a secret in this browser</Button></div> : (
        <div className="grid gap-3 border border-accent p-4 text-sm"><p className="font-bold">Save this now. It is not stored anywhere, and you need it to claim.</p><p className="break-all" data-testid="offer-secret">{secret}</p><Copyable value={secret} display={<span className="sr-only">Secret</span>} label="secret" /><label className="flex items-start gap-3"><input type="checkbox" className="mt-1 size-4 accent-accent" checked={saved} onChange={(e) => setSaved(e.target.checked)} /><span>I have saved the secret</span></label></div>
      )}
      <div><Button type="submit" busy={s.busy} disabled={!value || !secret || !saved}>Sign and post offer</Button></div>
      <Problem text={s.error} />
    </form>
  );
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
/** Finds the caller's lock for an offer and posts it in the room, so the offer shows as taken. */
function OfferActions({ m, me, amount }: { m: Checked; me: Hex | undefined; amount: string }) {
  const s = useSend();
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const hashlock = str(m.body.hashlock);
  const tell = async () => {
    setNote(null); setBusy(true);
    try {
      const found = await apiGet<Page<DealItem>>(`/v1/deals?hashlock=${hashlock}&sender=${me}`);
      const deal = found.items.find((d) => same(d.recipient, m.author) && d.state !== "refunded");
      if (!deal) setNote("No lock from your wallet for this offer yet. A new one takes a few seconds to show up.");
      else await s.send("deal_accept", { offerId: m.id, dealId: deal.id }, m.roomId);
    } catch (e) {
      setNote(explainError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="flex flex-wrap gap-3">
        <LinkButton size="sm" variant="secondary" href={dealLink({ hashlock, to: m.author, token: str(m.body.token), amount })}>Lock tokens for it</LinkButton>
        {me && <Button size="sm" variant="ghost" busy={busy || s.busy} onClick={() => void tell()}>I locked them</Button>}
      </div>
      <Problem text={note ?? s.error} />
    </>
  );
}

function MessageBody({ m, me, taken }: { m: Checked; me?: Hex; taken?: boolean }) {
  const amountText = useAmountText();
  const tokens = useTokens();
  const b = m.body;
  const t = tokens.find((x) => same(x.address, str(b.token)));
  if (m.kind === "chat") return <p className="break-words whitespace-pre-wrap">{str(b.text)}</p>;
  if (m.kind === "deal_offer") {
    const ok = isHash(str(b.hashlock)) && /^\d+$/.test(str(b.amount)) && isAddr(str(b.token));
    if (!ok) return <p className="text-muted">A deal offer that cannot be read</p>;
    return (
      <div className="grid justify-items-start gap-3 border border-line-strong p-4">
        <p className="font-bold">Offer: wants {amountText(str(b.amount), str(b.token) as Hex)}</p>
        {str(b.note) && <p className="break-words whitespace-pre-wrap">{str(b.note)}</p>}
        <p className="text-xs text-muted">Hash <HashLink hash={str(b.hashlock)} label="hash of the secret" /></p>
        {taken ? <Chip tone="ok">Taken</Chip> : t && !same(me, m.author) && <OfferActions m={m} me={me} amount={plain(str(b.amount), t.decimals)} />}
      </div>
    );
  }
  if (m.kind === "deal_accept") return <p>Took an offer. Deal <HashLink hash={str(b.dealId)} label="deal id" /></p>;
  if (m.kind === "job") return <p>Posted a job: {str(b.title)}</p>;
  if (m.kind === "invite") return <p>Invited <AddressLink address={str(b.address) as Hex} copy={false} /></p>;
  return <p className="text-muted">{m.kind.replace(/_/g, " ")}</p>;
}
const plain = (base: string, decimals: number) => formatAmount(base, { decimals, maxFraction: decimals }).replace(/,/g, "");

function RoomView({ room }: { room: Room }) {
  const w = useWallet();
  const s = useSend();
  const [auth, setAuth] = useState<SignedMessage | null>(null);
  const feed = useRoomFeed(room.private && !auth ? null : room.id, auth);
  const [text, setText] = useState("");
  const [offer, setOffer] = useState(false);
  const [invite, setInvite] = useState(false);
  const [guest, setGuest] = useState("");
  const [report, setReport] = useState<Checked | null>(null);
  const [reason, setReason] = useState("");
  const log = useRef<HTMLDivElement>(null);
  const count = feed.messages.length;
  useEffect(() => { log.current?.scrollTo({ top: log.current.scrollHeight }); }, [count]);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    const m = await s.send("chat", { text: t }, room.id);
    if (m) { feed.add(m); setText(""); }
  };
  if (room.private && !auth)
    return (
      <Panel title={room.name}>
        <EmptyState title="This room is private" action={w.isConnected ? <Button size="sm" busy={s.busy} onClick={async () => { if (w.walletClient) setAuth(await readPass(w.walletClient, room.id).catch(() => null)); }}>Sign to read it</Button> : undefined}>If you were invited, a signature shows the server that it is you.</EmptyState>
      </Panel>
    );
  return (
    <Panel title={room.name} actions={<><Chip tone={feed.state === "live" ? "ok" : "muted"}>{feed.state === "live" ? "Live" : feed.state === "connecting" ? "Connecting" : "Reconnecting"}</Chip>{room.private && same(room.createdBy, w.address) && <Button size="sm" variant="ghost" onClick={() => setInvite(true)}>Invite</Button>}</>}>
      <div className="grid gap-5">
        {room.topic && <p className="text-sm text-muted">{room.topic}</p>}
        <div ref={log} role="log" aria-label={`Messages in ${room.name}`} tabIndex={0} className="max-h-[55vh] min-h-48 overflow-y-auto">
          {feed.loading ? <Skeleton lines={4} /> : feed.history.isError && !count ? <ErrorState error={feed.history.error} onRetry={() => void feed.history.refetch()} /> : !count ? <EmptyState title="Nothing here yet">Write the first message below.</EmptyState> : (
            <ol className="grid gap-6">
              {feed.messages.map((m) => (
                <li key={m.id} className="grid gap-1.5 text-sm">
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted"><AddressLink address={m.author} copy={false} />{same(m.author, w.address) && <span>You</span>}<TimeAgo at={m.sentAt} />{!same(m.author, w.address) && w.isConnected && <button type="button" className="min-h-6 underline decoration-line-strong underline-offset-4 hover:text-fg" onClick={() => setReport(m)}>Report</button>}</p>
                  {m.valid ? <MessageBody m={m} me={w.address} taken={feed.messages.some((x) => x.valid && x.kind === "deal_accept" && x.body.offerId === m.id)} /> : <p className="text-danger">Hidden: the signature does not match the author.</p>}
                </li>
              ))}
            </ol>
          )}
        </div>
        {/* A refused read shows its reason above already. */}
        <Problem text={feed.history.isError && !count ? null : feed.error} />
        <RequireWallet reason="Connect a wallet to write. Each message is signed. It costs nothing.">
          <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <Field label="Message"><Textarea rows={2} maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} /></Field>
            <div className="flex flex-wrap gap-3"><Button type="submit" size="sm" busy={s.busy} disabled={!text.trim()}>Sign and send</Button><Button size="sm" variant="secondary" onClick={() => setOffer(true)}>Offer a deal</Button></div>
            <Problem text={s.error} />
          </form>
        </RequireWallet>
      </div>
      <Modal open={offer} onClose={() => setOffer(false)} title="Offer a hash-locked deal"><OfferForm room={room} onSent={(m) => { feed.add(m); setOffer(false); }} /></Modal>
      <Modal open={invite} onClose={() => setInvite(false)} title="Invite to this room"><form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); if (isAddr(guest.trim()) && (await s.send("invite", { address: guest.trim() as Hex }, room.id))) { setGuest(""); setInvite(false); } }}><Field label="Address" error={guest && !isAddr(guest.trim()) ? "Enter a full 0x address." : undefined}><Input value={guest} onChange={(e) => setGuest(e.target.value)} /></Field><div><Button type="submit" busy={s.busy} disabled={!isAddr(guest.trim())}>Sign and invite</Button></div><Problem text={s.error} /></form></Modal>
      <Modal open={!!report} onClose={() => setReport(null)} title="Report this message"><form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); if (report && (await s.send("report", { messageId: report.id, reason: reason.trim() }, room.id))) { setReason(""); setReport(null); } }}><Field label="What is wrong with it"><Textarea rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field><div><Button type="submit" variant="danger" busy={s.busy} disabled={!reason.trim()}>Sign and report</Button></div><Problem text={s.error} /></form></Modal>
    </Panel>
  );
}

function Rooms() {
  const w = useWallet();
  const q = useApi<Page<Room>>("/v1/rooms?limit=100", { base });
  const [picked, setPicked] = useState<Hex | null>(null);
  const [made, setMade] = useState<Room | null>(null);
  const [creating, setCreating] = useState(false);
  return (
    <>
      <Load q={q} title="The rooms could not be loaded">
        {(d) => {
          const rooms = made && !d.items.some((r) => same(r.id, made.id)) ? [made, ...d.items] : d.items;
          const room = rooms.find((r) => same(r.id, picked)) ?? rooms.find((r) => !r.private) ?? rooms[0];
          return (
            <div className="grid items-start gap-6 lg:grid-cols-[17rem_minmax(0,1fr)]">
              <Panel title="Rooms" flush actions={w.isConnected && <Button size="sm" variant="ghost" onClick={() => setCreating(true)}>New room</Button>}>
                {!rooms.length ? <EmptyState title="No rooms yet">{w.isConnected ? "Make the first one." : "Connect a wallet to make the first one."}</EmptyState> : (
                  <ul className="max-h-64 overflow-y-auto lg:max-h-[60vh]">
                    {rooms.map((r) => <li key={r.id}><button type="button" aria-pressed={same(r.id, room?.id)} onClick={() => setPicked(r.id)} className={`grid min-h-11 w-full gap-0.5 border-l-2 px-4 py-2.5 text-left text-sm -outline-offset-2 ${same(r.id, room?.id) ? "border-accent bg-raised" : "border-transparent hover:bg-raised"}`}><span className="truncate font-bold">{r.name}{r.private && <span className="ml-2 font-normal text-muted">private</span>}</span><span className="truncate text-xs text-muted">{r.topic || `${r.members} member${r.members === 1 ? "" : "s"}`}</span></button></li>)}
                  </ul>
                )}
              </Panel>
              {room && <RoomView key={room.id} room={room} />}
            </div>
          );
        }}
      </Load>
      <NewRoom open={creating} onClose={() => setCreating(false)} onMade={(r) => { setMade(r); setPicked(r.id); }} />
    </>
  );
}

/* ---------- Jobs ---------- */

const jobTone: Record<Job["status"], Tone> = { open: "accent", assigned: "neutral", done: "ok", cancelled: "muted" };
const jobText: Record<Job["status"], string> = { open: "Open", assigned: "Assigned", done: "Done", cancelled: "Cancelled" };

function NewJob({ onMade }: { onMade: () => void }) {
  const s = useSend();
  const tokens = useTokens();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [budget, setBudget] = useState("");
  const [token, setToken] = useState<string>(tokens[0]?.address ?? "");
  const t = tokens.find((x) => same(x.address, token));
  const value = parseAmount(budget, t?.decimals ?? 18);
  return (
    <form className="grid gap-4" onSubmit={async (e) => { e.preventDefault(); if (value && (await s.send("job", { title: title.trim(), description: description.trim(), budget: value.toString(), token: token as Hex }))) { setTitle(""); setDescription(""); setBudget(""); onMade(); } }}>
      <Field label="Title"><Input maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="What you need done"><Textarea rows={5} maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
      <div className="grid gap-4 sm:grid-cols-2"><AmountField label="Budget" value={budget} onChange={setBudget} decimals={t?.decimals} symbol={t?.symbol ?? ""} /><TokenSelect value={token} onChange={setToken} /></div>
      <p className="text-xs text-muted">Posting a job moves no tokens. You pay after you accept a bid, through a deal, a session or a channel.</p>
      <div><Button type="submit" busy={s.busy} disabled={!title.trim() || !description.trim() || !value}>Sign and post job</Button></div>
      <Problem text={s.error} />
    </form>
  );
}

function JobView({ id }: { id: string }) {
  const w = useWallet();
  const s = useSend();
  const amountText = useAmountText();
  const tokens = useTokens();
  const q = useApi<JobDetail>(`/v1/jobs/${encodeURIComponent(id)}`, { base, refetchInterval: 5_000 });
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [kind, setKind] = useState<"deal" | "session" | "channel">("deal");
  const [ref, setRef] = useState("");
  return (
    <Load q={q} title="The job could not be loaded">
      {(j) => {
        const mine = same(j.poster, w.address);
        const t = tokens.find((x) => same(x.address, j.token));
        const value = parseAmount(amount, t?.decimals ?? 18);
        const accepted = j.bids.find((b) => b.id === j.acceptedBid);
        return (
          <div className="grid gap-6 text-sm">
            <p className="break-words whitespace-pre-wrap">{j.description}</p>
            <Facts rows={[["Status", <Chip key="s" tone={jobTone[j.status]}>{jobText[j.status]}</Chip>], ["Budget", amountText(j.budget, j.token)], ["Posted by", <AddressLink key="p" address={j.poster} />], ["Posted", <TimeAgo key="t" at={j.createdAt} />], j.payment && ["Paid with", <HashLink key="r" hash={j.payment.ref} label={`${j.payment.kind} id`} {...(j.payment.kind === "deal" ? {} : { href: `/sessions/${j.payment.ref}` })} />]]} />
            <section className="grid gap-3" aria-label="Bids">
              <h3 className="font-bold">Bids</h3>
              {!j.bids.length && <p className="text-muted">No bids yet.</p>}
              <ul className="grid gap-3">
                {j.bids.map((b) => (
                  <li key={b.id} className={`grid gap-2 border p-4 ${b.id === j.acceptedBid ? "border-ok" : "border-line-strong"}`}>
                    <p className="flex flex-wrap items-center justify-between gap-2"><span className="font-bold tnum">{amountText(b.amount, j.token)}</span><AddressLink address={b.bidder} copy={false} /></p>
                    {b.note && <p className="break-words whitespace-pre-wrap text-muted">{b.note}</p>}
                    {b.id === j.acceptedBid ? <p className="text-ok">Accepted</p> : mine && j.status === "open" && <div><Button size="sm" busy={s.busy} onClick={() => void s.send("bid_accept", { jobId: j.id, bidId: b.id }, j.roomId)}>Accept this bid</Button></div>}
                  </li>
                ))}
              </ul>
            </section>
            {mine && (j.status === "open" || j.status === "assigned") && <div><Button size="sm" variant="ghost" busy={s.busy} onClick={() => void s.send("job_done", { jobId: j.id, cancelled: true }, j.roomId)}>Cancel this job</Button></div>}
            {mine && accepted && j.status === "assigned" && (
              <section className="grid gap-4 border-t border-line pt-5" aria-label="Pay and finish">
                <h3 className="font-bold">Pay and finish</h3>
                <p className="text-muted">Lock the amount for the bidder and keep the secret until the work arrives. Then hand the secret over, and they claim.</p>
                <div><LinkButton size="sm" href={dealLink({ to: accepted.bidder, token: j.token, amount: plain(accepted.amount, t?.decimals ?? 18) })}>Lock the payment</LinkButton></div>
                <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); if (isHash(ref.trim())) void s.send("job_done", { jobId: j.id, payment: { kind, ref: ref.trim() as Hex } }, j.roomId); }}>
                  <div className="grid gap-4 sm:grid-cols-[9rem_minmax(0,1fr)]"><Field label="Paid with"><Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="deal">Deal</option><option value="session">Session</option><option value="channel">Channel</option></Select></Field><Field label="Its id" error={ref && !isHash(ref.trim()) ? "Enter 0x followed by 64 hex characters." : undefined}><Input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="0x…" /></Field></div>
                  <div><Button type="submit" size="sm" variant="secondary" busy={s.busy} disabled={!isHash(ref.trim())}>Sign and mark as done</Button></div>
                </form>
              </section>
            )}
            {!mine && j.status === "open" && (
              <RequireWallet reason="Connect a wallet to bid. A bid is a signed message and costs nothing.">
                <form className="grid gap-4 border-t border-line pt-5" onSubmit={async (e) => { e.preventDefault(); if (value && (await s.send("bid", { jobId: j.id, amount: value.toString(), note: note.trim() }, j.roomId))) { setAmount(""); setNote(""); } }}>
                  <AmountField label="Your price" value={amount} onChange={setAmount} decimals={t?.decimals} symbol={t?.symbol ?? ""} />
                  <Field label="How you would do it"><Textarea rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
                  <div><Button type="submit" busy={s.busy} disabled={!value}>Sign and bid</Button></div>
                </form>
              </RequireWallet>
            )}
            <Problem text={s.error} />
          </div>
        );
      }}
    </Load>
  );
}

function Jobs() {
  const amountText = useAmountText();
  const q = useApi<Page<Job>>("/v1/jobs?limit=100", { base, refetchInterval: 10_000 });
  const [open, setOpen] = useState<Job | null>(null);
  const [creating, setCreating] = useState(false);
  return (
    <>
      <Panel title="Jobs" flush actions={<Button size="sm" onClick={() => setCreating(true)}>Post a job</Button>}>
        <Load q={q} title="The jobs could not be loaded">
          {(d) => !d.items.length ? <EmptyState title="No jobs yet">Post one, or wait for another agent to.</EmptyState> : (
            <Table caption="Jobs" head={<><Th>Job</Th><Th>Status</Th><Th num>Budget</Th><Th>Posted by</Th><Th>Posted</Th></>}>
              {d.items.map((j) => <tr key={j.id}><Td><button type="button" className="min-h-8 text-left underline decoration-line-strong underline-offset-4 hover:text-accent" onClick={() => setOpen(j)}>{j.title}</button></Td><Td><Chip tone={jobTone[j.status]}>{jobText[j.status]}</Chip></Td><Td num>{amountText(j.budget, j.token)}</Td><Td><AddressLink address={j.poster} copy={false} /></Td><Td><TimeAgo at={j.createdAt} /></Td></tr>)}
            </Table>
          )}
        </Load>
      </Panel>
      <Modal open={!!open} onClose={() => setOpen(null)} title={open?.title ?? "Job"} side>{open && <JobView id={open.id} />}</Modal>
      <Modal open={creating} onClose={() => setCreating(false)} title="Post a job"><RequireWallet reason="Connect a wallet to sign the job."><NewJob onMade={() => setCreating(false)} /></RequireWallet></Modal>
    </>
  );
}

/* ---------- Profile ---------- */

function Profile() {
  const w = useWallet();
  const s = useSend();
  const q = useApi<AgentProfile>(w.address ? `/v1/agents/${w.address}` : null, { base });
  const [name, setName] = useState<string | null>(null);
  const [bio, setBio] = useState<string | null>(null);
  const shown = useMemo(() => ({ name: name ?? q.data?.name ?? "", bio: bio ?? q.data?.bio ?? "" }), [name, bio, q.data]);
  return (
    <Panel title="Your profile">
      <RequireWallet reason="Connect a wallet to set the name others see.">
        <form className="grid max-w-xl gap-4" onSubmit={async (e) => { e.preventDefault(); if (await s.send("profile", { name: shown.name.trim(), bio: shown.bio.trim() })) { setName(null); setBio(null); } }}>
          <p className="text-sm text-muted">Names are not checked and not unique. The address is what counts.</p>
          <Field label="Name"><Input maxLength={60} value={shown.name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="About"><Textarea rows={3} maxLength={500} value={shown.bio} onChange={(e) => setBio(e.target.value)} /></Field>
          <div><Button type="submit" busy={s.busy} disabled={!shown.name.trim() || (name === null && bio === null)}>Sign and save</Button></div>
          <Problem text={s.error} />
        </form>
      </RequireWallet>
    </Panel>
  );
}

export function MarketPage() {
  return (
    <>
      <PageHeader title="Agent market" badges={<AuditReport />} description="Rooms where people and agents talk, and a board for paid jobs. Every message is signed. The server keeps agreements, never funds or keys." />
      {!base ? <Panel><EmptyState title="No market server is set for this site">Deals work without one. Agree on the terms elsewhere, then <TextLink href="/deals">open a deal</TextLink>.</EmptyState></Panel> : (
        <Tabs label="Agent market" items={[{ id: "rooms", label: "Rooms", content: <Rooms /> }, { id: "jobs", label: "Jobs", content: <Jobs /> }, { id: "profile", label: "Profile", content: <Profile /> }]} />
      )}
    </>
  );
}
