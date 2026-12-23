/**
 * Buys and sells real launched tokens through the swap code, on a local fork of mainnet. Skipped unless SWAP_FORK_RPC
 * points at one: `anvil --fork-url https://rpc.mainnet.chain.robinhood.com`, with SWAP_FORK_TOKENS as a comma-separated list.
 */
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, parseEther, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { curveAbi, encodeV4Swap, findRoute, getQuote, minOut, permit2Abi, permitTypes, routerAbi, routerArgs, venues, type Side } from "../src/features/swap/pons";

const rpc = process.env.SWAP_FORK_RPC;
const tokens = (process.env.SWAP_FORK_TOKENS ?? "").split(",").filter(Boolean) as Address[];

describe.skipIf(!rpc)("trades on a mainnet fork", () => {
  const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc ?? "http://127.0.0.1"] } } });
  it.each(tokens)("%s: what the quote says is what arrives", { timeout: 120_000 }, async (token) => {
    const pub = createPublicClient({ chain, transport: http(rpc, { timeout: 60_000 }) });
    const account = privateKeyToAccount(generatePrivateKey());
    const wallet = createWalletClient({ account, chain, transport: http(rpc, { timeout: 60_000 }) });
    await pub.request({ method: "anvil_setBalance", params: [account.address, "0xde0b6b3a7640000"] } as never);
    const balance = () => pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
    const mined = async (hash: `0x${string}`) => {
      const r = await pub.waitForTransactionReceipt({ hash });
      expect(r.status).toBe("success");
      return r.gasUsed * r.effectiveGasPrice;
    };
    const route = await findRoute(pub as never, token);
    if (route.kind !== "pool" && route.kind !== "curve") throw new Error(`no market: ${JSON.stringify(route)}`);
    // The same gas margin as useTx.
    const send = async (call: object) => {
      const gas = await pub.estimateContractGas({ ...call, account } as never);
      return mined(await wallet.writeContract({ ...call, gas: (gas * 125n) / 100n } as never));
    };
    const trade = async (side: Side, amountIn: bigint, tighten = 0n) => {
      const q = await getQuote(pub as never, route, side, amountIn, account.address);
      const min = minOut(q, 100) + tighten;
      const value = side === "buy" ? amountIn : 0n;
      let gas = 0n;
      const spender = route.kind === "curve" ? route.curve : venues.permit2;
      if (side === "sell") gas += await send({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amountIn] });
      if (route.kind === "curve") gas += await send({ address: route.curve, abi: curveAbi, functionName: side, args: [amountIn, min, account.address], value });
      else {
        const deadline = (await pub.getBlock()).timestamp + 1200n;
        const swap = encodeV4Swap(route.key, side, amountIn, min);
        let args = routerArgs(swap, deadline);
        if (side === "sell") {
          const [, , nonce] = await pub.readContract({ address: venues.permit2, abi: permit2Abi, functionName: "allowance", args: [account.address, token, venues.router] });
          const message = { details: { token, amount: amountIn, expiration: Number(deadline), nonce }, spender: venues.router, sigDeadline: deadline };
          const signature = await wallet.signTypedData({ domain: { name: "Permit2", chainId: 4663, verifyingContract: venues.permit2 }, types: permitTypes, primaryType: "PermitSingle", message });
          args = routerArgs(swap, deadline, { message, signature });
        }
        gas += await send({ address: venues.router, abi: routerAbi, functionName: "execute", args, value });
      }
      return { q, gas };
    };

    const { q: bought } = await trade("buy", parseEther("0.01"));
    const got = await balance();
    expect(got).toBeGreaterThan(0n);
    expect(got).toBe(bought.out);

    await expect(trade("buy", parseEther("0.01"), bought.out)).rejects.toThrow(/V4TooLittleReceived|SlippageExceeded/);

    const before = await pub.getBalance({ address: account.address });
    const { q: sold, gas } = await trade("sell", got);
    expect(await balance()).toBe(0n);
    expect((await pub.getBalance({ address: account.address })) - before + gas).toBe(sold.out);
    // There and back costs two fees and the price impact, and nothing hidden.
    expect(Number(sold.out) / 1e16).toBeGreaterThan(1 - (2 * route.feeBps) / 10_000 - 0.01);
    console.log(token, route.kind, `fee ${route.feeBps} bps, impact ${bought.impactBps} bps, 0.01 ETH back as ${Number(sold.out) / 1e18}`);
  });
});
