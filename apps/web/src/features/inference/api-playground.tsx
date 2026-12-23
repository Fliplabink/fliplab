"use client";
import { useMemo, useState } from "react";
import { paymentHeaders, wireChat, type ChatRequest } from "@infer/sdk";
import { Button, Field, Panel, Tabs, Textarea } from "@/components/ui";
import { gatewayUrl } from "@/lib/api";
import { chain } from "@/lib/chain";
import { explainError } from "@/lib/errors";
import { money } from "@/features/shared/bits";
import type { CatalogModel, Offer } from "./catalog";
import type { Channel } from "./channel-chat";
import type { Identity } from "./identity";

const start = (model: string) => JSON.stringify({ model, messages: [{ role: "user", content: "Explain a hash in one sentence." }], max_tokens: 128, temperature: "0", seed: 0, stream: true }, null, 2);

export function parseRequest(text: string): { request: ChatRequest; error: null } | { request: null; error: string } {
  try {
    const o = JSON.parse(text) as ChatRequest;
    if (!o || typeof o !== "object" || !Array.isArray(o.messages) || !o.messages.length) return { request: null, error: "The request needs a messages list with at least one message." };
    if (!o.messages.every((m) => m && typeof m.role === "string")) return { request: null, error: "Every message needs a role." };
    return { request: o, error: null };
  } catch {
    return { request: null, error: "This is not valid JSON." };
  }
}

export function CodeBlock({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid gap-2">
      <pre tabIndex={0} aria-label={label} className="max-h-96 overflow-auto border border-line-strong bg-bg p-4 text-xs leading-relaxed">{code}</pre>
      <div><Button size="sm" variant="ghost" onClick={() => void navigator.clipboard.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); })}>{copied ? "Copied" : "Copy"}<span className="sr-only"> {label}</span></Button></div>
    </div>
  );
}

const shell = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function ApiPlayground({ identity, model, offer, channel }: { identity: Identity | null; model: CatalogModel | null; offer: Offer | null; channel: Channel }) {
  const { record } = channel;
  const id = record?.modelId ?? model?.modelId ?? "";
  const [text, setText] = useState<string | null>(null);
  const body = text ?? start(id);
  const parsed = useMemo(() => parseRequest(body), [body]);
  const [answer, setAnswer] = useState<string | null>(null);
  const [curl, setCurl] = useState<{ code: string | null; error: string | null; busy: boolean }>({ code: null, error: null, busy: false });
  const endpoint = gatewayUrl || offer?.miner.endpoint || "";
  const cost = parsed.request && channel.session ? channel.session.estimateCost(parsed.request) : null;
  const wrongModel = !!parsed.request && !!id && typeof parsed.request.model === "string" && parsed.request.model !== id;
  const short = cost !== null && channel.session !== null && cost > channel.session.available;

  const send = async () => {
    if (!parsed.request) return;
    setAnswer(null);
    const before = channel.messages;
    const shown = parsed.request.messages.map((m) => ({ role: m.role as "user", content: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "") }));
    if (await channel.run(parsed.request, before.concat(shown))) setAnswer("ok");
  };
  const last = answer ? [...channel.messages].reverse().find((m) => m.turn) : null;
  const sign = async () => {
    if (!record || !identity || !parsed.request) return;
    setCurl({ code: null, error: null, busy: true });
    try {
      const wire = wireChat(record.modelId, parsed.request);
      const signed = record.stateSignature ? { state: record.state, signature: record.stateSignature } : undefined;
      const headers = await paymentHeaders({ signer: identity.signer, ctx: identity.client.contracts.ctx("SpendVault"), channelId: record.channelId, body: wire, miner: record.miner, ...(signed ? { state: signed } : {}) });
      const lines = [`curl -N ${shell(`${endpoint}/v1/chat/completions`)}`, `-H 'content-type: application/json'`, ...Object.entries(headers).map(([k, v]) => `-H ${shell(`${k}: ${v}`)}`), `-d ${shell(JSON.stringify(wire))}`];
      setCurl({ code: lines.join(" \\\n  "), error: null, busy: false });
    } catch (e) {
      setCurl({ code: null, error: explainError(e), busy: false });
    }
  };
  const plain = `curl ${endpoint || "$GATEWAY"}/v1/models`;
  const ts = `import { ChannelSession, FileChannelStore, InferClient, signerFromAccount } from "@infer/sdk";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
const client = new InferClient({ chain, deployment, account });
const channel = await ChannelSession.open(
  { client, signer: signerFromAccount(account), store },
  {
    miner: "${offer?.miner.address ?? "0x..."}",
    modelId: "${id}",
    deposit: 10n ** 18n,
    expiry: BigInt(Math.floor(Date.now() / 1000) + 86_400),${gatewayUrl ? `\n    endpoint: "${gatewayUrl}",` : ""}
  },
);
const answer = await channel.turn({
  messages: [{ role: "user", content: "Explain a hash in one sentence." }],
  max_tokens: 128,
});
console.log(answer.content, answer.turn.root);
await channel.close();`;
  return (
    <div className="grid gap-6">
      <Panel title="Request">
        <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <Field label="Chat completion request" error={parsed.error ?? (wrongModel ? `This channel is for ${id}. The model in the request must match.` : undefined)}>
            <Textarea rows={13} spellCheck={false} className="text-xs" value={body} onChange={(e) => setText(e.target.value)} />
          </Field>
          <div className="flex flex-wrap items-center gap-4">
            <Button type="submit" busy={channel.busy} disabled={!channel.session || !parsed.request || wrongModel || short || !!record?.closed}>Send</Button>
            {channel.busy && <Button variant="ghost" onClick={channel.stop}>Stop</Button>}
            {!channel.session && <p className="text-xs text-muted">Open or continue a channel to send this.</p>}
            {cost !== null && <p className={`text-xs tnum ${short ? "text-danger" : "text-muted"}`}>{short ? "This could cost more than the channel has left." : `At most about ${money(cost, 8)}`}</p>}
          </div>
          {channel.notice && <p role="alert" className="text-sm text-danger">{channel.notice.text}</p>}
          {channel.partial !== null && <pre aria-live="polite" className="max-h-72 overflow-auto border-l-2 border-accent pl-4 text-xs whitespace-pre-wrap">{channel.partial || "Waiting for the first words."}</pre>}
        </form>
      </Panel>
      {last?.turn && (
        <Panel title="Response">
          <CodeBlock label="response" code={JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: last.content } }], usage: { prompt_tokens: last.turn.inputTokens, completion_tokens: last.turn.outputTokens }, turn: { channelId: record?.channelId, index: last.turn.index, leaf: last.turn.leaf, transcriptRoot: last.turn.root, cost: last.turn.cost } }, null, 2)} />
        </Panel>
      )}
      <Panel title="From your own code">
        <Tabs label="Code samples" items={[
          { id: "curl", label: "curl", content: (
            <div className="grid gap-5 text-sm">
              <CodeBlock label="curl command that lists models" code={plain} />
              <p>A paid turn carries your signature for one channel, one request and one use. Sign the request above to get a command that works once.</p>
              <div><Button size="sm" variant="secondary" busy={curl.busy} disabled={!record || !!record.closed || !identity || !parsed.request || !endpoint} onClick={() => void sign()}>Sign a curl command</Button></div>
              {curl.error && <p role="alert" className="text-danger">{curl.error}</p>}
              {curl.code && <><CodeBlock label="signed curl command" code={curl.code} /><p className="text-xs text-muted">If you run it, that turn happens outside this page, and the page can no longer continue the channel. For anything beyond a test, use the SDK or the CLI, which keep the running total for you.</p></>}
            </div>
          ) },
          { id: "ts", label: "TypeScript", content: <div className="grid gap-4 text-sm"><CodeBlock label="TypeScript sample" code={ts} /><p className="text-xs text-muted"><code>chain</code> is chain {chain.id}, <code>deployment</code> is the address file from the contracts page and <code>store</code> is where the channel record lives. The key needs tokens for the deposit and ETH for gas.</p></div> },
          { id: "cli", label: "OpenAI clients", content: <div className="grid gap-3 text-sm"><p>Tools that speak the OpenAI or Anthropic API can use the network through the CLI. It runs a proxy on your machine that opens the channel, signs each turn and checks the answers.</p><p><a className="underline underline-offset-4 hover:text-accent" href="/docs/cli">Read the CLI guide</a></p></div> },
        ]} />
      </Panel>
    </div>
  );
}
