import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { createPublicClient, createWalletClient, fallback, http, WaitForTransactionReceiptTimeoutError } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { abis, isAddressHex, ZERO_ADDRESS, type Hex } from "@infer/protocol";
import { z } from "zod";
import { Cooldowns } from "./cooldown.js";
import { assertFaucetChain, type Env } from "./env.js";

export { assertFaucetChain, loadEnv, type Env } from "./env.js";
export { Cooldowns, ipGroup } from "./cooldown.js";
export const VERSION = "0.1.0";

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}
/** Sends the grant. Throws when nothing was sent; "pending" means sent but not yet seen in a block. */
export interface Sender {
  chainId(): Promise<number>;
  send(to: Hex): Promise<{ txHash: Hex; status: "confirmed" | "pending" }>;
}

export function makeSender(env: Env): Sender {
  const account = privateKeyToAccount(env.FAUCET_KEY as Hex);
  const t = (u: string) => http(u, { timeout: 15_000 });
  const transport = env.RPC_FALLBACK_URL ? fallback([t(env.RPC_URL), t(env.RPC_FALLBACK_URL)]) : t(env.RPC_URL);
  const reader = createPublicClient({ chain: env.chain, transport });
  const wallet = createWalletClient({ chain: env.chain, transport, account });
  let queue: Promise<unknown> = Promise.resolve();
  return {
    chainId: () => reader.getChainId(),
    async send(to) {
      // One submission at a time keeps nonces in order.
      const sent = queue.then(async () => {
        const { request } = await reader.simulateContract({ account, address: env.deployment.contracts.InferenceToken, abi: abis.InferenceToken, functionName: "transfer", args: [to, env.FAUCET_AMOUNT] });
        return wallet.writeContract(request);
      });
      queue = sent.catch(() => undefined);
      const txHash = await sent;
      try {
        const r = await reader.waitForTransactionReceipt({ hash: txHash, timeout: 30_000 });
        if (r.status !== "success") throw new Error("Transfer reverted");
        return { txHash, status: "confirmed" };
      } catch (e) {
        if (e instanceof WaitForTransactionReceiptTimeoutError) return { txHash, status: "pending" };
        throw e;
      }
    },
  };
}

const body = z.object({ address: z.string().refine((s): s is Hex => isAddressHex(s) && s !== ZERO_ADDRESS, "must be an address") }).strict();

export type AppOptions = {
  env: Pick<Env, "chain" | "deployment" | "FAUCET_AMOUNT" | "FAUCET_COOLDOWN_SECONDS" | "FAUCET_STATE_DIR" | "RATE_LIMIT_PER_MIN"> & Partial<Pick<Env, "CORS_ORIGIN" | "TRUST_PROXY_HOPS">>;
  sender: Sender; logger?: boolean;
};
export async function buildApp({ env, sender, logger = false }: AppOptions): Promise<FastifyInstance> {
  assertFaucetChain(env.chain.id);
  assertFaucetChain(await sender.chainId()); // what the RPC says counts, not only what the configuration says
  const hops = env.TRUST_PROXY_HOPS ?? 0;
  const cooldowns = new Cooldowns(env.FAUCET_STATE_DIR, env.FAUCET_COOLDOWN_SECONDS);
  const app = Fastify({
    logger: logger ? { level: "info", serializers: { req: (r: FastifyRequest) => ({ method: r.method, route: r.routeOptions?.url }), res: (r) => ({ statusCode: r.statusCode }) } } : false,
    bodyLimit: 4096,
    trustProxy: hops ? (_address: string, hop: number) => hop < hops : false,
  });
  await app.register(cors, { origin: env.CORS_ORIGIN ? env.CORS_ORIGIN.split(",").map((s) => s.trim()) : false, methods: ["GET", "POST"] });
  await app.register(rateLimit, { global: true, max: env.RATE_LIMIT_PER_MIN, timeWindow: 60_000, errorResponseBuilder: (_r, ctx) => new HttpError(429, "rate_limited", `Too many requests. Try again in ${Math.ceil(ctx.ttl / 1000)} s`) });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: { code: err.code, message: err.message, ...err.extra } });
    if (err instanceof z.ZodError) return reply.status(400).send({ error: { code: "invalid_request", message: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") } });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error({ name: err instanceof Error ? err.name : "unknown" }, "request failed");
    return reply.status(status).send({ error: status < 500 ? { code: "invalid_request", message: (err as Error).message } : { code: "internal_error", message: "Internal error" } });
  });

  const token = env.deployment.contracts.InferenceToken;
  app.get("/health", { config: { rateLimit: false } }, async () => ({ ok: true, service: "faucet", version: VERSION }));
  app.get("/v1/faucet", async () => ({ chainId: env.chain.id, token, amount: env.FAUCET_AMOUNT.toString(), cooldown: env.FAUCET_COOLDOWN_SECONDS }));
  app.post("/v1/faucet", async (req) => {
    const { address } = body.parse(req.body);
    const retryAt = cooldowns.reserve(address, req.ip);
    if (retryAt !== null) throw new HttpError(429, "cooldown", "This address or network already received test tokens. Try again later", { retryAt });
    let sent: Awaited<ReturnType<Sender["send"]>>;
    try {
      sent = await sender.send(address);
    } catch (e) {
      cooldowns.release(address, req.ip);
      app.log.error({ name: e instanceof Error ? e.name : "unknown" }, "transfer failed");
      throw new HttpError(503, "transfer_failed", "The faucet could not send tokens. It may be empty; try again later");
    }
    return { ...sent, amount: env.FAUCET_AMOUNT.toString(), token, chainId: env.chain.id, nextAvailableAt: Math.floor(Date.now() / 1000) + env.FAUCET_COOLDOWN_SECONDS };
  });
  return app;
}
