import { contractNames } from "@infer/config";
import { decodeAbiParameters, parseAbiParameters, zeroAddress } from "viem";
import { describe, expect, it } from "vitest";
import { checkTokenAddress } from "../scripts/deployment";
import { curveOut, encodeV4Swap, impactBps, minOut, routerArgs } from "../src/features/swap/pons";

const e18 = 10n ** 18n;
const curve = { quoteReserve: 2n * e18, tokenReserve: 1_000_000_000n * e18, sellable: 700_000_000n * e18, feeBps: 100n, taxBps: 0n, snipeBps: 0n };

describe("curve quotes", () => {
  it("takes the fee off a buy before pricing and off a sell after pricing", () => {
    expect(curveOut(curve, "buy", e18)).toEqual({ out: (99n * e18 / 100n * curve.tokenReserve) / (2n * e18 + 99n * e18 / 100n), spent: e18 });
    const gross = (e18 * curve.quoteReserve) / (curve.tokenReserve + e18);
    expect(curveOut(curve, "sell", e18).out).toBe(gross - gross / 100n);
  });
  it("always leaves a buyer 1% during the opening tax", () => {
    expect(curveOut({ ...curve, snipeBps: 9_900n }, "buy", e18).out).toBeGreaterThan(0n);
  });
  it("fills what is left and scales the minimum to the full amount", () => {
    const { out, spent } = curveOut(curve, "buy", 100n * e18);
    expect(out).toBe(curve.sellable);
    expect(spent).toBeLessThan(5n * e18);
    const min = minOut({ amountIn: 100n * e18, out, spent, impactBps: 0 }, 0);
    expect(min).toBe((out * 100n * e18) / spent);
  });
});

it("price impact compares rates and never goes below zero", () => {
  expect(impactBps(100n, 90n, 1_000n, 1_000n)).toBe(1_000);
  expect(impactBps(100n, 110n, 1_000n, 1_000n)).toBe(0);
});
it("the minimum follows the slippage limit", () => {
  expect(minOut({ amountIn: 10n, out: 10_000n, spent: 10n, impactBps: 0 }, 100)).toBe(9_900n);
});
it("asks the router to swap, pay the input and take the minimum", () => {
  const token = "0x00000000000000000000000000000000000000AA";
  const input = encodeV4Swap({ currency0: zeroAddress, currency1: token, fee: 0, tickSpacing: 200, hooks: zeroAddress }, "sell", 5n, 3n);
  const [actions, params] = decodeAbiParameters(parseAbiParameters("bytes, bytes[]"), input);
  expect(actions).toBe("0x060c0f");
  const pair = parseAbiParameters("address, uint256");
  expect(decodeAbiParameters(pair, params[1]!)).toEqual([token, 5n]);
  expect(decodeAbiParameters(pair, params[2]!)).toEqual([zeroAddress, 3n]);
  expect(routerArgs(input, 9n)[0]).toBe("0x10");
});
it("refuses a build that trades another token than the contracts use", () => {
  const at = (i: number) => `0x${i.toString(16).padStart(40, "0")}`;
  const json = JSON.stringify({ chainId: 4663, startBlock: 0, deployedAt: 0, dealTokens: [], contracts: Object.fromEntries(contractNames.map((n) => [n, at(7)])) });
  expect(() => checkTokenAddress(at(8), json)).toThrow("NEXT_PUBLIC_TOKEN_ADDRESS");
  expect(() => checkTokenAddress(at(7), json)).not.toThrow();
  expect(() => checkTokenAddress(at(8), "")).not.toThrow();
});
