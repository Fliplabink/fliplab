import { encodeAbiParameters, encodePacked, isAddressEqual, keccak256, parseAbi, parseAbiParameters, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";

/**
 * Trading a token launched on Pons, on Robinhood Chain mainnet. Sources for every address are in
 * the launchpad's contracts. A v3 launch trades in a Uniswap v4 pool from the start. A v2 launch trades on its own
 * curve first and moves to a pool once the curve sells out.
 */
export const venues = {
  chainId: 4663,
  factories: ["0x134216dE473810945cD63d6c874e7a5c42E64ced", "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e"] as const satisfies readonly Address[],
  quoter: "0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94" as Address,
  router: "0x8876789976dEcBfCbBbe364623C63652db8C0904" as Address,
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address,
};

const factoryAbi = parseAbi([
  "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "struct FeePolicy { address protocolFeeRecipient; uint16 protocolFeeShareBps; uint16 buybackBurnBps; uint16 hookFeeBps; uint16 maxInternalPriceImpactBps; }",
  "function getLaunchedToken(address token) view returns (LaunchedToken)",
  "function getLaunchFeePolicy(address token) view returns (FeePolicy)",
  "function hookOf(address token) view returns (address)",
  "function memeHook() view returns (address)",
]);
export const curveAbi = parseAbi([
  "function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) payable returns (uint256 tokensOut)",
  "function sell(uint256 tokensIn, uint256 minQuoteOut, address recipient) returns (uint256 quoteOut)",
  "function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)",
  "function sellableTokens() view returns (uint256)",
  "function feeBps() view returns (uint256)",
  "function creatorTaxBps() view returns (uint256)",
  "function currentSnipeTaxBps(address recipient) view returns (uint256)",
  "function readyToGraduate() view returns (bool)",
  "error SlippageExceeded(uint256, uint256)",
  "error CurveGraduated()",
]);
export const quoterAbi = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
]);
export const routerAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
  "error ExecutionFailed(uint256 commandIndex, bytes message)",
  "error TransactionDeadlinePassed()",
  "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)",
  "error AllowanceExpired(uint256 deadline)",
  "error InsufficientAllowance(uint256 amount)",
]);
export const permit2Abi = parseAbi(["function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)"]);

export type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
export type Side = "buy" | "sell";
export type Route =
  | { kind: "curve"; token: Address; curve: Address; feeBps: number }
  | { kind: "pool"; token: Address; key: PoolKey; feeBps: number }
  /** The curve is sold out and the pool does not exist yet. Usually over within a minute. */
  | { kind: "moving"; token: Address }
  /** Launched against something other than ETH, or not on a factory this page knows. */
  | { kind: "none"; token: Address; reason: "unknown" | "not-eth" };

const BPS = 10_000n;

/** Finds where the token trades right now. */
export async function findRoute(client: PublicClient, token: Address): Promise<Route> {
  for (const [i, factory] of venues.factories.entries()) {
    const at = { address: factory, abi: factoryAbi } as const;
    const launch = await client.readContract({ ...at, functionName: "getLaunchedToken", args: [token] });
    if (!launch.exists || !isAddressEqual(launch.token, token)) continue;
    if (!isAddressEqual(launch.pairToken, zeroAddress)) return { kind: "none", token, reason: "not-eth" };
    if (launch.phase === 2) {
      const [policy, hooks] = await Promise.all([
        client.readContract({ ...at, functionName: "getLaunchFeePolicy", args: [token] }),
        i === 0 ? client.readContract({ ...at, functionName: "hookOf", args: [token] }) : client.readContract({ ...at, functionName: "memeHook" }),
      ]);
      // ETH is the zero address, so it always sorts first.
      const key = { currency0: zeroAddress, currency1: token, fee: launch.poolFee, tickSpacing: launch.tickSpacing, hooks };
      return { kind: "pool", token, key, feeBps: policy.hookFeeBps + launch.creatorTaxBps };
    }
    if (launch.phase !== 0) return { kind: "moving", token };
    const curve = { address: launch.curve, abi: curveAbi } as const;
    const [fee, tax, closed] = await Promise.all([
      client.readContract({ ...curve, functionName: "feeBps" }),
      client.readContract({ ...curve, functionName: "creatorTaxBps" }),
      client.readContract({ ...curve, functionName: "readyToGraduate" }),
    ]);
    return closed ? { kind: "moving", token } : { kind: "curve", token, curve: launch.curve, feeBps: Number(fee + tax) };
  }
  return { kind: "none", token, reason: "unknown" };
}

type CurveState = { quoteReserve: bigint; tokenReserve: bigint; sellable: bigint; feeBps: bigint; taxBps: bigint; snipeBps: bigint };
/** The curve's own integer arithmetic, in its own order. `spent` is below `amountIn` when the buy takes all that is left. */
export function curveOut(s: CurveState, side: Side, amountIn: bigint): { out: bigint; spent: bigint } {
  const swap = (x: bigint, from: bigint, to: bigint) => (x * to) / (from + x);
  if (side === "sell") {
    const gross = swap(amountIn, s.tokenReserve, s.quoteReserve);
    return { out: gross - (gross * s.feeBps) / BPS - (gross * s.taxBps) / BPS, spent: amountIn };
  }
  const cap = BPS - s.feeBps - s.taxBps - 100n;
  const snipe = s.snipeBps > cap ? cap : s.snipeBps;
  const net = amountIn - (amountIn * s.feeBps) / BPS - (amountIn * s.taxBps) / BPS - (amountIn * snipe) / BPS;
  const out = swap(net, s.quoteReserve, s.tokenReserve);
  if (out <= s.sellable) return { out, spent: amountIn };
  const need = (s.sellable * s.quoteReserve) / (s.tokenReserve - s.sellable) + 1n;
  const keep = BPS - s.feeBps - s.taxBps - snipe;
  const gross = (need * BPS + keep - 1n) / keep;
  return { out: s.sellable, spent: gross < amountIn ? gross : amountIn };
}

export type Quote = { amountIn: bigint; out: bigint; /** Below `amountIn` when a buy takes the last tokens on the curve. The rest is refunded. */ spent: bigint; impactBps: number };

/** How much worse the rate is than for a very small trade, in basis points. Fees are the same on both and cancel out. */
export function impactBps(amount: bigint, out: bigint, tinyIn: bigint, tinyOut: bigint): number {
  if (amount === 0n || tinyOut === 0n) return 0;
  const kept = (out * tinyIn * 1_000_000n) / (amount * tinyOut);
  return kept >= 1_000_000n ? 0 : Number((1_000_000n - kept) / 100n);
}
const tiny = (amount: bigint) => (amount / 10_000n > 1_000_000n ? amount / 10_000n : amount);

export async function getQuote(client: PublicClient, route: Extract<Route, { kind: "curve" | "pool" }>, side: Side, amountIn: bigint, user: Address): Promise<Quote> {
  const small = tiny(amountIn);
  if (route.kind === "curve") {
    const curve = { address: route.curve, abi: curveAbi } as const;
    const [[quoteReserve, tokenReserve], sellable, feeBps, taxBps, snipeBps] = await Promise.all([
      client.readContract({ ...curve, functionName: "getReserves" }),
      client.readContract({ ...curve, functionName: "sellableTokens" }),
      client.readContract({ ...curve, functionName: "feeBps" }),
      client.readContract({ ...curve, functionName: "creatorTaxBps" }),
      client.readContract({ ...curve, functionName: "currentSnipeTaxBps", args: [user] }),
    ]);
    const s = { quoteReserve, tokenReserve, sellable, feeBps, taxBps, snipeBps };
    const full = curveOut(s, side, amountIn);
    const ref = curveOut(s, side, small);
    return { amountIn, ...full, impactBps: impactBps(full.spent, full.out, ref.spent, ref.out) };
  }
  const ask = async (exactAmount: bigint) => {
    const { result } = await client.simulateContract({
      address: venues.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle",
      args: [{ poolKey: route.key, zeroForOne: side === "buy", exactAmount, hookData: "0x" }],
    });
    return result[0];
  };
  const [out, tinyOut] = await Promise.all([ask(amountIn), ask(small)]);
  return { amountIn, out, spent: amountIn, impactBps: impactBps(amountIn, out, small, tinyOut) };
}

/** The least the trade may return. On a partly filled buy the curve compares rates, so it is scaled to the full amount. */
export const minOut = (q: Quote, slippageBps: number) => (q.out * q.amountIn * (BPS - BigInt(slippageBps))) / (q.spent * BPS);

const keyType = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey";
const swapParams = parseAbiParameters(`(${keyType}, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, uint256 minHopPriceX36, bytes hookData) swap`);
const currencyAmount = parseAbiParameters("address currency, uint256 amount");
const V4_SWAP = 0x10, PERMIT2_PERMIT = 0x0a;
const SWAP_EXACT_IN_SINGLE = 6, SETTLE_ALL = 12, TAKE_ALL = 15;

/** One input for the router's V4_SWAP command: swap, pay the whole input, take at least the minimum. */
export function encodeV4Swap(key: PoolKey, side: Side, amountIn: bigint, min: bigint): Hex {
  const buying = side === "buy";
  const [from, to] = buying ? [key.currency0, key.currency1] : [key.currency1, key.currency0];
  const swap = encodeAbiParameters(swapParams as never, [{ poolKey: key, zeroForOne: buying, amountIn, amountOutMinimum: min, minHopPriceX36: 0n, hookData: "0x" }] as never);
  return encodeAbiParameters(parseAbiParameters("bytes actions, bytes[] params"), [
    encodePacked(["uint8", "uint8", "uint8"], [SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]),
    [swap, encodeAbiParameters(currencyAmount, [from, amountIn]), encodeAbiParameters(currencyAmount, [to, min])],
  ]);
}

export const permitTypes = {
  PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }],
  PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }, { name: "sigDeadline", type: "uint256" }],
} as const;
export type Permit = { details: { token: Address; amount: bigint; expiration: number; nonce: number }; spender: Address; sigDeadline: bigint };
const permitInput = parseAbiParameters("((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permit, bytes signature");

export function routerArgs(swap: Hex, deadline: bigint, permit?: { message: Permit; signature: Hex }) {
  return permit
    ? ([encodePacked(["uint8", "uint8"], [PERMIT2_PERMIT, V4_SWAP]), [encodeAbiParameters(permitInput, [permit.message, permit.signature]), swap], deadline] as const)
    : ([encodePacked(["uint8"], [V4_SWAP]), [swap], deadline] as const);
}

export const poolId = (k: PoolKey) => keccak256(encodeAbiParameters(parseAbiParameters("address, address, uint24, int24, address"), [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
export const swapErrorAbis = [curveAbi, routerAbi] as unknown as Abi[];
