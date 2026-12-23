import { randomBytes } from "node:crypto";
import { ChannelSession, getJson, joinUrl, postJson, type InferClient } from "@infer/sdk";
import { sameHex, type Hex } from "@infer/protocol";
import { childEnv, codexConfig, makeCodexHome, runChild, type Agent } from "./child.js";
import { needUrl } from "./env.js";
import type { Context, KeyFlags } from "./context.js";
import { CliError, checkEndpoint, clean, nestedLimits, parseAddress, parseDuration, showAmount, showTime } from "./format.js";
import { Payer, type ChannelSummary } from "./payer.js";
import { startProxy } from "./proxy.js";

export type LaunchFlags = KeyFlags & {
  miner?: string; endpoint?: string; model: string; budget: string; maxChannel: string; topUp: string; owner?: string; duration: string; exec?: string; allowDemo?: boolean;
};
export const MODEL_NOTE = "Open-weight models are smaller than the top closed models. Answers may be simpler and tool use less reliable.";

type Info = { miner?: string; demo?: boolean; demoLabel?: string; models?: { modelId: string; contextLength?: number; toolCalls?: boolean }[] };
type MatchReply = { miner: { miner: Hex; endpoint: string } };

/** Finds the miner to pay and the URL to send requests to. */
async function findMiner(ctx: Context, client: InferClient, f: LaunchFlags): Promise<{ miner: Hex; endpoint: string }> {
  let miner = f.miner ? parseAddress(f.miner, "--miner") : null;
  const direct = f.endpoint ? checkEndpoint(f.endpoint) : null;
  if (!miner && direct) {
    const info = await getJson<Info>(joinUrl(direct, "/info"), ctx.io.http).catch(() => null);
    if (!info?.miner) throw new CliError("This endpoint does not say which miner it belongs to. Add --miner <address>");
    miner = parseAddress(info.miner, "The miner address of this endpoint");
  }
  if (!miner) {
    const r = await postJson<MatchReply>(joinUrl(checkEndpoint(needUrl(ctx.env, "GATEWAY_URL"), "GATEWAY_URL"), "/v1/match"), { model: f.model, ...(f.allowDemo ? { allowDemo: true } : {}) }, ctx.io.http);
    miner = parseAddress(r.miner.miner, "The matched miner");
  }
  if (direct) return { miner, endpoint: direct };
  if (ctx.env.GATEWAY_URL) return { miner, endpoint: checkEndpoint(ctx.env.GATEWAY_URL, "GATEWAY_URL") };
  return { miner, endpoint: checkEndpoint((await client.registry.get(miner)).endpoint, "The endpoint of this miner") };
}

export async function launch(ctx: Context, agent: Agent, f: LaunchFlags, args: readonly string[]): Promise<number> {
  const { io } = ctx;
  const limits = nestedLimits(f);
  const seconds = parseDuration(f.duration);
  if (seconds > 30 * 86400) throw new CliError("--duration may be at most 30d");
  const account = await ctx.account(f);
  const client = ctx.client(account);
  const owner = f.owner ? parseAddress(f.owner, "--owner") : account.address;
  const viaVault = !sameHex(owner, account.address);
  const { miner, endpoint } = await findMiner(ctx, client, f);
  const onChain = await client.registry.get(miner);
  const listing = onChain.models.find((m) => m.modelId === f.model);
  if (!onChain.active) throw new CliError("This miner is not active right now");
  if (!listing) throw new CliError(`This miner does not list ${f.model}. It lists: ${onChain.models.map((m) => clean(m.modelId)).join(", ") || "no models"}`);
  // The miner's own description. A gateway does not serve /info, so the registered endpoint is asked.
  const info = await Promise.resolve()
    .then(() => getJson<Info>(joinUrl(f.endpoint ? endpoint : checkEndpoint(onChain.endpoint), "/info"), { ...ctx.io.http, timeoutMs: 5000 }))
    .catch(() => null);
  const details = info?.models?.find((m) => m.modelId === f.model);

  const started = performance.now();
  const chainStart = await ctx.now(client);
  const now = () => chainStart + (performance.now() - started) / 1000;
  let expiry = BigInt(chainStart + seconds);
  const symbol = clean(await ctx.symbol(client));
  if (viaVault) {
    const [{ limits: v }, left] = await Promise.all([client.spendVault.limitsOf(owner, account.address), client.spendVault.remaining(owner, account.address)]);
    if (v.expiry <= BigInt(chainStart + 300)) throw new CliError(`${owner} has not set up ${account.address} as a session key, or it has expired`);
    if (limits.maxChannel > v.perChannelCap) throw new CliError(`--max-channel is above the session key's limit of ${showAmount(v.perChannelCap)} per channel`);
    if (left < limits.topUp) throw new CliError(`The session key may still spend ${showAmount(left)} ${symbol}, less than one --top-up`);
    if (left < limits.budget) io.err(`Note: the session key may still spend ${showAmount(left)} ${symbol}, less than --budget.`);
    if (v.expiry < expiry) expiry = v.expiry;
  } else {
    const balance = await client.token.balanceOf(account.address);
    if (balance < limits.topUp) throw new CliError(`${account.address} holds ${showAmount(balance)} ${symbol}, less than one --top-up`);
  }

  if (info?.demo) io.err(`${clean(info.demoLabel ?? "This is a demo miner")}`);
  io.err(MODEL_NOTE);
  io.err("The miner can read your prompts and the files the agent sends. Do not send secrets.");
  if (details?.toolCalls === false) io.err(`${f.model} cannot call tools on this miner, so the agent can answer in text but not read or change files.`);
  if (details?.contextLength) io.err(`${f.model} reads and writes at most ${details.contextLength} tokens at once. Larger requests are refused by the miner.`);
  io.err(`Miner ${miner}. Price per million tokens: ${showAmount(listing.priceInPerM)} ${symbol} in, ${showAmount(listing.priceOutPerM)} ${symbol} out.`);
  io.err(`Limits: ${showAmount(limits.topUp)} per top-up, ${showAmount(limits.maxChannel)} per channel, ${showAmount(limits.budget)} ${symbol} in total. Channels expire ${showTime(expiry)}.`);

  const locks = ctx.locks(client.contracts.chain.id);
  const options = ctx.session(client, account);
  // While the agent owns the terminal, notes wait until it has ended.
  let waiting: string[] | null = null;
  const log = (line: string) => void (waiting ? waiting.push(line) : io.err(line));
  const payer = new Payer({
    limits, log, now, ...(details?.contextLength ? { contextLength: details.contextLength } : {}), onEnded: (id) => locks.release(id),
    open: async (deposit) => {
      const s = await ChannelSession.open(options, { miner, modelId: f.model, deposit, expiry, owner, endpoint });
      locks.take(s.id);
      return s;
    },
  });
  const token = randomBytes(32).toString("base64url");
  let proxy: Awaited<ReturnType<typeof startProxy>> | null = null;
  let home: Awaited<ReturnType<typeof makeCodexHome>> | null = null;
  try {
    await payer.start();
    proxy = await startProxy({ token, modelId: f.model, turn: payer.turn, ...(details?.toolCalls === undefined ? {} : { toolCalls: details.toolCalls }), log: () => undefined });
    if (agent === "codex") home = await makeCodexHome(codexConfig({ proxyUrl: proxy.url, modelId: f.model, ...(details?.contextLength ? { contextLength: details.contextLength } : {}) }));
    const env = childEnv(io.env, { proxyUrl: proxy.url, token, modelId: f.model, ...(details?.contextLength ? { contextLength: details.contextLength } : {}), ...(home ? { codexHome: home.dir } : {}) });
    waiting = [];
    return await runChild(f.exec ?? agent, args, env).catch((e: NodeJS.ErrnoException) => {
      throw e.code === "ENOENT" ? new CliError(`"${f.exec ?? agent}" was not found. Install it, or give its path with --exec`) : e;
    });
  } finally {
    // A second Ctrl-C during the close would leave the channel open, so it is ignored for this short time.
    const hold = () => io.err("Closing the channel, please wait");
    process.on("SIGINT", hold);
    process.on("SIGTERM", hold);
    const notes = waiting ?? [];
    waiting = null;
    notes.forEach((l) => io.err(l));
    try {
      if (payer.stopReason) io.err(payer.stopReason);
      await proxy?.close();
      await home?.remove();
      const all = await payer.closeAll();
      for (const c of all) locks.release(c.id);
      report(all, symbol, io.err);
    } finally {
      process.off("SIGINT", hold);
      process.off("SIGTERM", hold);
    }
  }
}
function report(all: ChannelSummary[], symbol: string, log: (s: string) => void): void {
  for (const c of all) {
    if (c.status === "Settled" || c.status === "Refunded") log(`Channel ${c.id} is settled. Paid ${showAmount(c.paid)} ${symbol}, ${showAmount(c.deposit - c.paid)} returned.`);
    else if (c.status === "Closing") log(`Channel ${c.id} is closing. Run "channel recover" after ${showTime(c.closingUntil!)} to get the unused part back. Signed so far: ${showAmount(c.signed)} ${symbol}.`);
    else log(`Channel ${c.id} is still open. Run "channel recover" to close it.`);
    if (c.note) log(`  Reason: ${clean(c.note)}`);
  }
}
