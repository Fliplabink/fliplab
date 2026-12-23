import { chainEnv, parseEnv } from "@infer/indexer";
import { z } from "zod";

const empty = (v: unknown) => (v === "" ? undefined : v);
const key = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 32-byte hex private key").transform((v) => v as `0x${string}`);
const schema = z.object({
  ...chainEnv,
  PORT: z.coerce.number().int().min(0).max(65535).default(4007),
  KEEPER_PRIVATE_KEY: key,
  /** Without it the keeper prepares epoch roots but does not post them. */
  REWARD_SIGNER_KEY: z.preprocess(empty, key.optional()),
  /** Public base URL of this service; goes on-chain as the epoch file address. */
  KEEPER_PUBLIC_URL: z.preprocess(empty, z.url().max(400).optional()),
  POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(15_000),
  EPOCH_INTERVAL_MS: z.coerce.number().int().min(100).default(300_000),
  /** 1: also pay out released miner shares, not only return their exposure. */
  KEEPER_WITHDRAW: z.enum(["0", "1", ""]).default("0").transform((v) => v === "1"),
  /** 0: no daily release while the reserve holds nothing. Then call release() by hand before the reserve is first funded. */
  RELEASE_WHEN_EMPTY: z.enum(["0", "1", ""]).default("1").transform((v) => v !== "0"),
  MIN_BALANCE_WEI: z.string().regex(/^\d+$/).default("5000000000000000").transform(BigInt),
  /** First funders that say nothing about common control: exchanges, pools, faucets. Published in every epoch file. */
  NEUTRAL_FUNDERS: z.string().default("").transform((v, ctx) => {
    const list = v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    for (const a of list) if (!/^0x[0-9a-f]{40}$/.test(a)) ctx.addIssue({ code: "custom", message: "must be a comma-separated list of addresses" });
    return list as `0x${string}`[];
  }),
  EXPLORER_API_URL: z.preprocess(empty, z.url().optional()),
}).refine((e) => !e.REWARD_SIGNER_KEY || e.KEEPER_PUBLIC_URL, { path: ["KEEPER_PUBLIC_URL"], message: "is required when REWARD_SIGNER_KEY is set" });
export type KeeperEnv = z.infer<typeof schema>;
export const loadKeeperEnv = (env?: NodeJS.ProcessEnv): KeeperEnv => parseEnv(schema, env);
