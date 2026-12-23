import path from "node:path";
import { getChain } from "@infer/config";
import { Claim, rewardLeaf, sameHex, verifyMerkleProof, type ClaimName, type Hex } from "@infer/protocol";
import { decodeError, getJson, joinUrl, postJson } from "@infer/sdk";
import { Command, CommanderError, Option } from "commander";
import { closeChannel, listChannels, openChannel, recoverChannels, topUpChannel } from "./channels.js";
import type { Agent } from "./child.js";
import { Context, type Io, type KeyFlags } from "./context.js";
import { needUrl } from "./env.js";
import { CliError, clean, parseAddress, parseHash, showAmount, showTime, table } from "./format.js";
import { createKeystore } from "./keystore.js";
import { MODEL_NOTE, launch, type LaunchFlags } from "./launch.js";

type Models = { data: { id: string; infer?: { demo?: boolean; miners?: number; minPriceInPerM?: string; minPriceOutPerM?: string; contextLength?: number | null; toolCalls?: boolean | null } }[] };
type Miners = { items: { address: string; tier: string; active: boolean; demo: boolean; latencyMs: number | null; endpoint: string; models: { modelId: string | null; priceInPerM: string; priceOutPerM: string }[] }[] };
type Claims = { items: { epoch: number; account: Hex; amount: string; proof: Hex[]; claimableAt: number; claimed: boolean }[]; nextCursor: string | null };

const amountOf = (s: string | undefined) => (s && /^\d+$/.test(s) ? showAmount(BigInt(s)) : "-");
const withKey = (c: Command) => c.option("--keystore <file>", "encrypted key file (default: INFER_KEYSTORE or wallet.json in INFER_HOME)").option("--password-file <file>", "read the keystore password from this file");

/** `name` is the installed command name, so renaming the binary also renames it in the help text. */
export function buildProgram(io: Io, setExit: (code: number) => void, name = "infer"): Command {
  const ctx = () => new Context(io);
  const program = new Command(name).description("Pay miners for AI inference and run coding agents on it").exitOverride().configureOutput({ writeOut: (s) => io.out(s.trimEnd()), writeErr: (s) => io.err(s.trimEnd()) });
  // Options after the agent's name belong to this program until "--"; the rest go to the agent untouched.
  program.enablePositionalOptions();

  const keys = program.command("keys").description("Manage local keys");
  keys.command("generate").description("Create a key and save it encrypted (mode 0600). Never replaces a file")
    .option("--out <file>", "where to write the keystore (default: wallet.json in INFER_HOME)").option("--password-file <file>", "read the password from this file")
    .action(async (f: { out?: string; passwordFile?: string }) => {
      const c = ctx();
      const file = f.out ?? c.keystorePath;
      const address = await createKeystore(file, await c.password({ file: f.passwordFile, repeat: true }));
      io.out(`Address ${address}\nSaved to ${path.resolve(file)}. Keep a copy and the password: neither can be restored.`);
    });

  program.command("faucet").description("Test tokens").command("request").argument("<address>").description("Ask the faucet for test tokens (test networks only)")
    .action(async (address: string) => {
      const c = ctx();
      if (c.env.CHAIN_ID && !getChain(c.env.CHAIN_ID).testnet) throw new CliError("The faucet exists on test networks only");
      const r = await postJson<{ amount: string; txHash: string; status: string }>(joinUrl(needUrl(c.env, "FAUCET_URL"), "/v1/faucet"), { address: parseAddress(address) }, io.http);
      io.out(`Sent ${amountOf(r.amount)} test tokens in transaction ${clean(r.txHash)}${r.status === "confirmed" ? "" : ", which is not confirmed yet"}.`);
    });

  program.command("models").description("Models that active miners serve, with the lowest price per million tokens").option("--json", "print the raw list")
    .action(async (f: { json?: boolean }) => {
      const r = await getJson<Models>(joinUrl(needUrl(ctx().env, "GATEWAY_URL"), "/v1/models"), io.http);
      if (f.json) return io.out(JSON.stringify(r.data, null, 2));
      if (r.data.length === 0) return io.out("No active miner lists a model right now.");
      io.out(table(["MODEL", "MINERS", "IN / 1M", "OUT / 1M", "CONTEXT", "TOOLS", "NOTE"], r.data.map(({ id, infer: i }) => [
        id, String(i?.miners ?? "-"), amountOf(i?.minPriceInPerM), amountOf(i?.minPriceOutPerM), String(i?.contextLength ?? "-"), i?.toolCalls == null ? "-" : i.toolCalls ? "yes" : "no", i?.demo ? "demo model" : "",
      ])));
      io.err(MODEL_NOTE);
    });
  program.command("miners").description("Registered miners").option("--json", "print the raw list").option("--all", "include miners that are not active")
    .action(async (f: { json?: boolean; all?: boolean }) => {
      const r = await getJson<Miners>(joinUrl(needUrl(ctx().env, "GATEWAY_URL"), "/v1/miners"), io.http);
      const items = r.items.filter((m) => f.all || m.active);
      if (f.json) return io.out(JSON.stringify(items, null, 2));
      if (items.length === 0) return io.out("No miners.");
      io.out(table(["MINER", "TIER", "STATE", "LATENCY", "MODELS (IN / OUT PER 1M)", "ENDPOINT"], items.map((m) => [
        m.address, m.tier, `${m.active ? "active" : "inactive"}${m.demo ? ", demo" : ""}`, m.latencyMs == null ? "-" : `${Math.round(m.latencyMs)} ms`,
        m.models.map((x) => `${x.modelId ?? "unknown"} (${amountOf(x.priceInPerM)} / ${amountOf(x.priceOutPerM)})`).join(", "), m.endpoint,
      ])));
    });

  const launcher = program.command("launch").description(`Run a coding agent that pays a miner per turn. ${MODEL_NOTE}`).enablePositionalOptions();
  for (const agent of ["claude", "codex"] as const satisfies readonly Agent[])
    withKey(launcher.command(agent)).passThroughOptions()
      .description(`Start ${agent} through a local proxy on 127.0.0.1. Only the environment of the started process changes. ${MODEL_NOTE}`)
      .requiredOption("--model <id>", "model to use").requiredOption("--budget <amount>", "most tokens this run may use").requiredOption("--max-channel <amount>", "most tokens in one channel, up to --budget")
      .requiredOption("--top-up <amount>", "size of the first deposit and of each automatic top-up step, up to --max-channel")
      .option("--miner <address>", "miner to pay (default: the gateway's best match)").option("--endpoint <url>", "send requests straight to this miner URL instead of the gateway")
      .option("--owner <address>", "pay from this address's SpendVault; the key must be its session key").option("--duration <time>", "lifetime of the channels", "24h")
      .option("--allow-demo", "let the gateway match demo miners").option("--exec <file>", `program to start instead of "${agent}"`)
      .argument("[args...]", "arguments for the agent, after --")
      .action(async (args: string[], f: LaunchFlags) => setExit(await launch(ctx(), agent, f, args)));

  const channel = program.command("channel").description("Payment channels opened from this machine");
  withKey(channel.command("open")).description("Open a channel").requiredOption("--miner <address>").requiredOption("--model <id>").requiredOption("--deposit <amount>", "tokens to lock")
    .option("--duration <time>", "lifetime of the channel", "24h").option("--owner <address>", "pay from this address's SpendVault").option("--endpoint <url>", "miner or gateway URL (default: the registered endpoint)")
    .action((f) => openChannel(ctx(), f));
  withKey(channel.command("topup").argument("<id>").argument("<amount>")).description("Add tokens to a channel").action((id: string, amount: string, f: KeyFlags) => topUpChannel(ctx(), id, amount, f));
  withKey(channel.command("close").argument("<id>")).description("Close a channel together with the miner").action((id: string, f: KeyFlags) => closeChannel(ctx(), id, f));
  withKey(channel.command("recover")).description("Close or finish every channel left behind by earlier runs").action(async (f: KeyFlags) => setExit((await recoverChannels(ctx(), f)) > 0 ? 1 : 0));
  channel.command("list").description("Channels recorded on this machine").option("--all", "include finished channels").option("--json", "print as JSON").action((f) => listChannels(ctx(), f));

  withKey(program.command("session").description("Fixed-fee sessions").command("dispute").argument("<id>", "session or channel id"))
    .description("Dispute one turn of finished work").requiredOption("--turn <number>", "turn number, starting at 0")
    .addOption(new Option("--claim <claim>", "what is wrong").choices(["WrongModel", "BadFingerprint", "BadTranscript", "EvidenceUnavailable"]).makeOptionMandatory()).option("--yes", "do not ask before a bond is put at risk")
    .action(async (idText: string, f: KeyFlags & { turn: string; claim: ClaimName; yes?: boolean }) => {
      const id = parseHash(idText);
      if (!/^\d{1,9}$/.test(f.turn) || !(f.claim in Claim)) throw new CliError("--turn must be a whole number");
      const c = ctx();
      const account = await c.account(f);
      const client = c.client(account);
      const turnIndex = Number(f.turn);
      const [bond, symbol, proof] = await Promise.all([client.disputes.bond(), c.symbol(client), client.proofs.get(id)]);
      if (proof.submittedAt === 0n) throw new CliError("No finished work is recorded with this id. Only finished work can be disputed");
      if (turnIndex >= proof.result.turns) throw new CliError(`This work has ${proof.result.turns} turns, numbered from 0`);
      if (!f.yes) {
        const answer = await io.ask(`Opening a dispute can cost a bond of up to ${showAmount(bond)} ${clean(symbol)}. A buyer's first dispute can be free. The bond is lost if the verifiers reject the claim. Continue? [y/N] `);
        if (answer === null) throw new CliError("No terminal to confirm. Add --yes to accept the bond");
        if (!/^y(es)?$/i.test(answer.trim())) return io.out("Nothing was sent.");
      }
      const d = await client.disputes.open({ workId: id, turnIndex, claim: f.claim });
      io.out(`Dispute ${d.disputeId} is open. Bond: ${showAmount(d.bond)} ${clean(symbol)}.`);
    });

  withKey(program.command("rewards").description("Daily rewards").command("claim")).description("Claim every reward that is ready for the loaded key").option("--account <address>", "claim for this account instead; tokens always go to that account")
    .action(async (f: KeyFlags & { account?: string }) => {
      const c = ctx();
      const api = needUrl(c.env, "API_URL");
      const key = await c.account(f);
      const client = c.client(key);
      const account = f.account ? parseAddress(f.account, "--account") : key.address;
      const symbol = clean(await c.symbol(client));
      const now = (await client.contracts.public.getBlock()).timestamp;
      let claimed = 0n, waiting = 0, failed = 0, cursor: string | null = null;
      const seen = new Set<string>();
      do {
        const page: Claims = await getJson<Claims>(joinUrl(api, `/v1/rewards/claims/${account}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`), io.http);
        for (const i of page.items) {
          if (!sameHex(i.account, account) || seen.has(String(i.epoch))) continue;
          seen.add(String(i.epoch));
          const epoch = BigInt(i.epoch), amount = BigInt(i.amount);
          // The API only supplies data. The chain decides what is claimable and which root counts.
          const [root, done] = await Promise.all([client.rewards.rootOf(epoch), client.rewards.isClaimed(epoch, account)]);
          if (done || root.cancelled) continue;
          if (now < root.claimableAt) {
            waiting++;
            io.out(`Epoch ${epoch}: ${showAmount(amount)} ${symbol} can be claimed after ${showTime(root.claimableAt)}.`);
            continue;
          }
          try {
            if (!verifyMerkleProof(root.root, rewardLeaf(epoch, account, amount), i.proof)) throw new CliError("the proof from the API does not match the root on the chain");
            await client.rewards.claim({ epoch, account, amount, proof: i.proof });
            claimed += amount;
            io.out(`Epoch ${epoch}: claimed ${showAmount(amount)} ${symbol}.`);
          } catch (e) {
            failed++;
            io.err(`Epoch ${epoch}: ${decodeError(e).message}`);
          }
        }
        cursor = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null;
      } while (cursor);
      io.out(claimed > 0n ? `Claimed ${showAmount(claimed)} ${symbol} in total.` : waiting > 0 ? "Nothing is ready yet." : "Nothing to claim.");
      setExit(failed > 0 ? 1 : 0);
    });
  return program;
}

/** Runs one command line and returns its exit code. Never throws. */
export async function runCli(argv: readonly string[], io: Io, name?: string): Promise<number> {
  let code = 0;
  try {
    await buildProgram(io, (c) => (code = c), name).parseAsync([...argv], { from: "user" });
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode;
    io.err(`Error: ${clean(e instanceof CliError ? e.message : decodeError(e).message)}`);
    return 1;
  }
  return code;
}
