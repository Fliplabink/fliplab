import { ContractFunctionRevertedError, UserRejectedRequestError, encodeErrorResult, parseAbi } from "viem";
import { expect, it } from "vitest";
import { explainError } from "@/lib/errors";

const abi = parseAbi(["error StakeTooLow(uint256 have, uint256 need)", "error SomethingOddHere()", "error Error(string)"]);
const revert = (data: `0x${string}`, known = true) => new ContractFunctionRevertedError({ abi: known ? abi : [], data, functionName: "f" });
it("turns reverts into sentences", () => {
  expect(explainError(revert(encodeErrorResult({ abi, errorName: "StakeTooLow", args: [1n, 2n] })))).toBe("The stake is too low for the declared capacity.");
  expect(explainError(revert(encodeErrorResult({ abi, errorName: "SomethingOddHere" })))).toBe("The contract refused: something odd here.");
  expect(explainError(revert(encodeErrorResult({ abi, errorName: "SomethingOddHere" }), false), [abi])).toBe("The contract refused: something odd here.");
});
it("covers wallet rejections and unknown values", () => {
  expect(explainError(new UserRejectedRequestError(new Error("no")))).toContain("You rejected");
  expect(explainError({ code: 4001 })).toContain("You rejected");
  expect(explainError(null)).toContain("no reason");
});
