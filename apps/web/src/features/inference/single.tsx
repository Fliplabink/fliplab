"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { parseEventLogs, type Abi } from "viem";
import { canonicalHash, type Hex, type Json, type WorkDetail } from "@infer/protocol";
import { SessionFlow, TurnRefusedError, wireChat } from "@infer/sdk";
import { Button, Copyable, DemoBadge, Field, HashLink, LinkButton, Panel, ProofChip, Select, Textarea, TxLink } from "@/components/ui";
import { gatewayUrl, useApi } from "@/lib/api";
import { chain } from "@/lib/chain";
import { getContracts } from "@/lib/deployment";
import { explainError } from "@/lib/errors";
import { formatAmount, formatInt, parseAmount, shortHash } from "@/lib/format";
import { TxStatus, useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { AmountField, Facts, money, TimeLeft } from "@/features/shared/bits";
import { useChainNow } from "@/features/shared/chain";
import { Bubble, SettingsFields, toRequest, type Settings, type TurnInfo } from "./channel-chat";
import { sessionQuote, type CatalogModel, type Offer } from "./catalog";
import type { Identity } from "./identity";
import { HashBlocks } from "./setup";
import { useKeyState } from "./session-key";

/** Kept in this tab so a reload does not lose a paid request. It has the prompt in it, so it never leaves the tab. */
type Pending = { chainId: number; sessionId: Hex; signer: Hex; wire: { [key: string]: Json }; prompt: string; acceptDeadline: number; fee: string; modelId: string; demo: boolean; answer?: { content: string; turn: TurnInfo; tx: Hex | null } };
const KEY = "infer.pending";
const read = (): Pending | null => {
  try {
    const p = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Pending | null;
    return p?.chainId === chain.id ? p : null;
  } catch {
    return null;
  }
};
const waits = [["300", "5 minutes"], ["900", "15 minutes"], ["3600", "1 hour"]] as const;
const speeds = [["60000", "1 minute"], ["300000", "5 minutes"], ["900000", "15 minutes"]] as const;

export function SingleAnswer({ identity, model, offer, settings, onSettings, onActive }: {
  identity: Identity; model: CatalogModel | null; offer: Offer | null; settings: Settings; onSettings: (s: Settings) => void; onActive: (on: boolean) => void;
}) {
  const w = useWallet();
  const tx = useTx();
  const now = useChainNow();
  const byKey = identity.kind === "key";
  const key = useKeyState(byKey ? identity : null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [text, setText] = useState("");
  const [fee, setFee] = useState("");
  const [wait, setWait] = useState("300");
  const [speed, setSpeed] = useState("60000");
  const [posting, setPosting] = useState(false);
  const [stage, setStage] = useState<"idle" | "waiting" | "running">("idle");
  const [partial, setPartial] = useState("");
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const running = useRef<string | null>(null);
  const save = useCallback((p: Pending | null) => { setPending(p); if (p) sessionStorage.setItem(KEY, JSON.stringify(p)); else sessionStorage.removeItem(KEY); onActive(!!p); }, [onActive]);

  const serve = useCallback(async (p: Pending) => {
    if (running.current === p.sessionId) return;
    running.current = p.sessionId;
    const c = (abort.current = new AbortController());
    setError(null); setPartial(""); setStage("waiting");
    try {
      const flow = new SessionFlow({ client: identity.client, signer: identity.signer });
      await flow.waitForAccept(p.sessionId, { signal: c.signal });
      setStage("running");
      const out = await flow.run({ sessionId: p.sessionId, wire: p.wire, ...(gatewayUrl ? { endpoint: gatewayUrl } : {}) }, { signal: c.signal, onChunk: (x) => setPartial((s) => s + (x.choices?.[0]?.delta?.content ?? "")) });
      const e = out.turn.entry;
      save({ ...p, answer: { content: out.content, tx: out.txHash, turn: { index: 0, cost: p.fee, inputTokens: Number(e.inputTokens), outputTokens: Number(e.outputTokens), root: out.turn.root, leaf: out.turn.leaf } } });
    } catch (e) {
      if (!c.signal.aborted) setError(e instanceof TurnRefusedError ? `The answer did not pass the checks, so nothing was signed. ${explainError(e)}` : explainError(e));
    } finally {
      if (running.current === p.sessionId) running.current = null;
      setStage("idle");
    }
  }, [identity, save]);
  useEffect(() => {
    const p = read();
    setPending(p); onActive(!!p);
    if (p && !p.answer && p.signer.toLowerCase() === identity.address.toLowerCase()) void serve(p);
    return () => { abort.current?.abort(); running.current = null; };
    // Only when the signer changes: `serve` guards against running twice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity.address]);

  const request = toRequest([{ role: "user", content: text.trim() || "x" }], settings);
  const quote = model && offer ? sessionQuote(model, offer, request) : null;
  const amount = fee === "" ? (quote?.fee ?? null) : parseAmount(fee);
  const limit = byKey ? key.remaining : w.tokenBalance;
  const keyReady = !byKey || (key.active && !!key.gas);
  const ready = !!text.trim() && !!amount && !!quote && now !== null && keyReady && (limit === undefined || amount <= limit);

  const post = async () => {
    if (!ready || !model || !offer) return;
    setError(null);
    const wire = wireChat(model.modelId, request);
    const acceptDeadline = now! + Number(wait);
    let sessionId: Hex | undefined;
    if (byKey) {
      setPosting(true);
      try {
        const done = await new SessionFlow({ client: identity.client, signer: identity.signer }).post({ modelId: model.modelId, modelHash: model.modelHash, request, fee: amount!, flops: quote!.flops, maxLatencyMs: Number(speed), acceptDeadline: BigInt(acceptDeadline), miner: offer.miner.address, owner: identity.owner! });
        sessionId = done.sessionId;
      } catch (e) {
        setError(explainError(e));
      } finally {
        setPosting(false);
      }
    } else {
      const done = await tx.run({
        label: "Pay into escrow", contract: "SessionEscrow", functionName: "postRequest",
        args: [{ agent: identity.address, modelHash: model.modelHash, maxLatencyMs: Number(speed), flops: quote!.flops, confidential: false, fee: amount!, acceptDeadline: BigInt(acceptDeadline), requestCommitment: canonicalHash(wire), preferredMiner: offer.miner.address }],
        approve: { spender: "SessionEscrow", amount: amount! },
      });
      if (!done) return;
      const logs = parseEventLogs({ abi: getContracts()!.SessionEscrow.abi as Abi, logs: done.receipt.logs, eventName: "SessionRequested" }) as unknown as { args: { sessionId: Hex } }[];
      sessionId = logs[0]?.args.sessionId ?? (done.result as Hex);
    }
    if (!sessionId) return;
    const p: Pending = { chainId: chain.id, sessionId, signer: identity.address, wire, prompt: text.trim(), acceptDeadline, fee: amount!.toString(), modelId: model.modelId, demo: offer.miner.demo };
    save(p); setText("");
    void w.refresh();
    void serve(p);
  };

  if (pending) return <PendingView p={pending} stage={stage} partial={partial} error={error} mine={pending.signer.toLowerCase() === identity.address.toLowerCase()} onRetry={() => void serve(pending)} onNew={() => { abort.current?.abort(); save(null); setError(null); setPartial(""); }} />;
  return (
    <Panel title="Buy one answer">
      <form className="grid gap-5" onSubmit={(e) => { e.preventDefault(); void post(); }}>
        <Field label="Your message" hint="The text goes to the miner. The chain only gets a hash of it."><Textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} /></Field>
        <div className="grid gap-4 sm:grid-cols-3">
          <AmountField label="Fee" value={fee === "" && quote ? formatAmount(quote.fee, { maxFraction: 18 }).replace(/,/g, "") : fee} onChange={setFee} max={limit} maxLabel={byKey ? "Key limit" : "Balance"} />
          <Field label="A miner must take it within"><Select value={wait} onChange={(e) => setWait(e.target.value)}>{waits.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
          <Field label="And answer within"><Select value={speed} onChange={(e) => setSpeed(e.target.value)}>{speeds.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        </div>
        {quote && <p className="text-xs text-muted">The fee starts at the miner&apos;s listed price for up to {formatInt(quote.tokens)} tokens. A lower fee may not be taken. If nobody takes it, you get it back.</p>}
        <SettingsFields value={settings} onChange={onSettings} />
        <div className="grid justify-items-start gap-2">
          <Button type="submit" busy={tx.busy || posting} disabled={!ready}>Pay and ask</Button>
          {!keyReady && <p className="text-xs text-muted">Finish setting up the session key first.</p>}
        </div>
        {posting && <p role="status" className="text-sm">The session key is posting the request on-chain.</p>}
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <TxStatus tx={tx} />
      </form>
    </Panel>
  );
}

function PendingView({ p, stage, partial, error, mine, onRetry, onNew }: { p: Pending; stage: "idle" | "waiting" | "running"; partial: string; error: string | null; mine: boolean; onRetry: () => void; onNew: () => void }) {
  const work = useApi<WorkDetail>(`/v1/sessions/${p.sessionId}`, { refetchInterval: 3_000 });
  const now = useChainNow();
  const late = !p.answer && now !== null && now > p.acceptDeadline;
  const a = p.answer;
  return (
    <Panel title={p.modelId} actions={p.demo && <DemoBadge />}>
      <div className="grid gap-6">
        <ol className="grid gap-7">
          <Bubble m={{ role: "user", content: p.prompt }} />
          {(a || stage === "running") && <Bubble m={{ role: "assistant", content: a?.content ?? partial }} live={!a} foot={a && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
              {work.data?.proof ? <ProofChip status={work.data.proofStatus} challengeDeadline={work.data.challengeDeadline} /> : <span>Signed. Waiting for the miner to put it on-chain.</span>}
              <span className="tnum">{money(a.turn.cost, 8)}</span><span className="tnum">{formatInt(a.turn.inputTokens)} in, {formatInt(a.turn.outputTokens)} out</span>
            </div>
          )} />}
        </ol>
        <div role="status" aria-live="polite" className="text-sm">
          {stage === "waiting" && !late && <p>Paid into escrow. Waiting for the miner to take it, <TimeLeft to={p.acceptDeadline} done="time is up" /> left.</p>}
          {stage === "running" && <p className="text-muted">The miner took the request and is answering.</p>}
        </div>
        {!mine && !a && <p className="text-sm text-muted">Another key or wallet paid for this request. Switch back to it to receive the answer.</p>}
        {error && <div role="alert" className="border border-danger p-4 text-sm"><p>{error}</p><p className="mt-2 text-muted">If the miner missed its deadline, the session page has the refund button.</p></div>}
        <Facts rows={[["Session", <HashLink key="s" hash={p.sessionId} href={`/sessions/${p.sessionId}`} label="session id" />], ["Fee", money(p.fee, 8)], a?.tx ? ["Result", <TxLink key="t" hash={a.tx} />] : null, a ? ["Transcript root", <span key="r" className="flex flex-wrap items-center gap-4"><HashBlocks hash={a.turn.root} /><Copyable value={a.turn.root} display={shortHash(a.turn.root, 8, 6)} label="transcript root" /></span>] : null]} />
        <div className="flex flex-wrap gap-3">
          <LinkButton href={`/sessions/${p.sessionId}`} size="sm">{a ? "Confirm or dispute" : "Open the session"}</LinkButton>
          {!a && stage === "idle" && mine && <Button size="sm" variant="secondary" onClick={onRetry}>Try again</Button>}
          {(a || late || error) && <Button size="sm" variant="ghost" onClick={onNew}>Ask something else</Button>}
        </div>
        {!a && (late || error) && <p className="text-xs text-muted">Asking something else drops this prompt from the tab. The session stays on its own page, where you can take the fee back.</p>}
      </div>
    </Panel>
  );
}
