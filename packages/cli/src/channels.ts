import { ChannelSession, decodeError, getJson, joinUrl, type CloseOutcome, type InferClient } from "@infer/sdk";
import { sameHex, type Hex } from "@infer/protocol";
import type { Context, KeyFlags } from "./context.js";
import { CliError, checkEndpoint, clean, parseAddress, parseAmount, parseDuration, parseHash, showAmount, showTime, table } from "./format.js";

export async function openChannel(ctx: Context, f: KeyFlags & { miner: string; model: string; deposit: string; duration: string; owner?: string; endpoint?: string }): Promise<void> {
  const miner = parseAddress(f.miner, "--miner"), deposit = parseAmount(f.deposit, "--deposit");
  const seconds = parseDuration(f.duration);
  const endpoint = f.endpoint ? checkEndpoint(f.endpoint) : undefined;
  const account = await ctx.account(f);
  const client = ctx.client(account);
  const expiry = BigInt((await ctx.now(client)) + seconds);
  const s = await ChannelSession.open(ctx.session(client, account), { miner, modelId: f.model, deposit, expiry, ...(f.owner ? { owner: parseAddress(f.owner, "--owner") } : {}), ...(endpoint ? { endpoint } : {}) });
  ctx.io.out(`Channel ${s.id} is open with ${showAmount(s.deposit)} ${clean(await ctx.symbol(client))}. It expires ${showTime(s.info.expiry)}.`);
}
/** Loads a local record and holds its lock while `use` runs. */
async function withChannel<T>(ctx: Context, f: KeyFlags, idText: string, use: (s: ChannelSession, client: InferClient) => Promise<T>): Promise<T> {
  const id = parseHash(idText, "The channel id");
  const account = await ctx.account(f);
  const client = ctx.client(account);
  const locks = ctx.locks(client.contracts.chain.id);
  if (!locks.take(id)) throw new CliError(`Process ${locks.holder(id) ?? "?"} is using this channel. End it first`);
  try {
    return await use(await ChannelSession.resume(ctx.session(client, account), id), client);
  } finally {
    locks.release(id);
  }
}
export const topUpChannel = (ctx: Context, id: string, amountText: string, f: KeyFlags) => {
  const amount = parseAmount(amountText);
  return withChannel(ctx, f, id, async (s, client) => {
    await s.topUp(amount);
    ctx.io.out(`Channel ${s.id} now holds ${showAmount(s.deposit)} ${clean(await ctx.symbol(client))}.`);
  });
};
function explain(ctx: Context, id: Hex, o: CloseOutcome, symbol: string): void {
  if (o.status === "Closing") ctx.io.out(`Channel ${id} is closing. Run "channel recover" after ${showTime(o.closingUntil ?? 0)} to finish.`);
  else ctx.io.out(`Channel ${id} is settled. ${showAmount(o.paid)} ${symbol} were paid.`);
  if (o.note) ctx.io.err(`  Note: ${clean(o.note)}`);
}
export const closeChannel = (ctx: Context, id: string, f: KeyFlags) =>
  withChannel(ctx, f, id, async (s, client) => explain(ctx, s.id, await s.close(), clean(await ctx.symbol(client))));

export async function listChannels(ctx: Context, f: { all?: boolean; json?: boolean }): Promise<void> {
  const client = ctx.client();
  const records = (await ctx.store(client.contracts.chain.id).list()).filter((r) => f.all || !r.closed).sort((a, b) => a.openedAt - b.openedAt);
  const locks = ctx.locks(client.contracts.chain.id);
  const rows = await Promise.all(records.map(async (r) => ({ r, c: await client.channels.get(r.channelId) })));
  if (f.json) {
    ctx.io.out(JSON.stringify(rows.map(({ r, c }) => ({
      channelId: r.channelId, status: c.status, miner: r.miner, modelId: r.modelId, deposit: c.deposit.toString(), signed: r.state.cumulativeAmount, turns: r.state.turnCount, expiry: r.expiry,
      challengeEndsAt: c.status === "Closing" ? Number(c.challengeEndsAt) : null, inUse: locks.holder(r.channelId) !== null,
    })), null, 2));
    return;
  }
  if (rows.length === 0) return ctx.io.out("No channels recorded on this machine.");
  ctx.io.out(table(["CHANNEL", "STATUS", "MODEL", "DEPOSIT", "SIGNED", "TURNS", "EXPIRES"], rows.map(({ r, c }) => [
    r.channelId, locks.holder(r.channelId) === null ? c.status : `${c.status} (in use)`, r.modelId, showAmount(c.deposit), showAmount(BigInt(r.state.cumulativeAmount)), String(r.state.turnCount), showTime(r.expiry),
  ])));
}

/**
 * Brings every recorded channel of the loaded key to an end: finishes closes whose challenge period is over, takes back
 * expired deposits and closes the rest. Channels in use by a running process are left alone. Returns the number of
 * channels that failed.
 */
export async function recoverChannels(ctx: Context, f: KeyFlags): Promise<number> {
  const account = await ctx.account(f);
  const client = ctx.client(account);
  const { chain, public: rpc } = client.contracts;
  const store = ctx.store(chain.id), locks = ctx.locks(chain.id);
  const symbol = clean(await ctx.symbol(client));
  const now = (await rpc.getBlock()).timestamp;
  const all = await store.list();
  const mine = all.filter((r) => !r.closed && sameHex(r.signer, account.address));
  let failed = 0;
  for (const r of mine) {
    const id = r.channelId;
    if (!locks.take(id)) {
      ctx.io.out(`Channel ${id} is in use by process ${locks.holder(id) ?? "?"}. Skipped.`);
      continue;
    }
    try {
      const c = await client.channels.get(id);
      const s = await ChannelSession.resume(ctx.session(client, account), id);
      if (c.status === "Closing") {
        if (now < c.challengeEndsAt) ctx.io.out(`Channel ${id} is closing. It can be finished after ${showTime(c.challengeEndsAt)}.`);
        else {
          await s.finishClose();
          const end = await client.channels.get(id);
          ctx.io.out(`Channel ${id} is settled. ${showAmount(end.cumulativeAmount)} ${symbol} were paid.`);
        }
      } else if (c.status === "Open" && now >= c.expiry) {
        await client.channels.expire(id);
        await store.put({ ...r, closed: true });
        ctx.io.out(`Channel ${id} had expired. The deposit went back to ${r.agent}.`);
      } else explain(ctx, id, await s.close(), symbol);
    } catch (e) {
      failed++;
      ctx.io.err(`Channel ${id} could not be recovered: ${decodeError(e).message}`);
    } finally {
      locks.release(id);
    }
  }
  failed += await recoverUnknown(ctx, client, account.address, new Set(all.map((r) => r.channelId.toLowerCase())), now);
  if (mine.length === 0) ctx.io.out("No open channels are recorded on this machine.");
  return failed;
}
/** Channels the API knows for this wallet but whose local record is lost. Only the plain on-chain steps are possible. */
async function recoverUnknown(ctx: Context, client: InferClient, account: Hex, known: Set<string>, now: bigint): Promise<number> {
  if (!ctx.env.API_URL) return 0;
  const view = await getJson<{ openChannels?: { id: Hex }[] }>(joinUrl(ctx.env.API_URL, `/v1/accounts/${account}`), ctx.io.http).catch(() => null);
  if (!view) {
    ctx.io.err("The API did not answer, so only channels recorded on this machine were checked.");
    return 0;
  }
  let failed = 0;
  for (const { id } of view.openChannels ?? []) {
    if (known.has(String(id).toLowerCase())) continue;
    try {
      const c = await client.channels.get(parseHash(id));
      if (!sameHex(c.agent, account) && !sameHex(c.signer, account)) continue;
      if (c.status === "Closing" && now >= c.challengeEndsAt) await client.channels.finalize(id);
      else if (c.status === "Open" && now >= c.expiry) await client.channels.expire(id);
      else if (c.status === "Open") await client.channels.closeByAgent(id);
      else {
        if (c.status === "Closing") ctx.io.out(`Channel ${id} is closing. It can be finished after ${showTime(c.challengeEndsAt)}.`);
        continue;
      }
      const end = await client.channels.get(id);
      ctx.io.out(`Channel ${id} has no record here. It is now ${end.status}${end.status === "Closing" ? ` until ${showTime(end.challengeEndsAt)}` : ""}.`);
    } catch (e) {
      failed++;
      ctx.io.err(`Channel ${id} could not be recovered: ${decodeError(e).message}`);
    }
  }
  return failed;
}
