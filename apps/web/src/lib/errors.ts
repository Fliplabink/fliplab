import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError, decodeErrorResult, parseAbi, type Abi, type Hex } from "viem";

const erc20Errors = parseAbi([
  "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
  "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
  "error ERC20InvalidReceiver(address receiver)",
]);

/** Plain sentences for contract errors that people are likely to meet. Anything else is spelled out from its name. */
const sentences: Record<string, string> = {
  ERC20InsufficientBalance: "Your token balance is too low for this.",
  ERC20InsufficientAllowance: "The contract is not allowed to take that many tokens yet. Approve the amount first.",
  InsufficientBalance: "The balance is too low for this.",
  EnforcedPause: "New sessions and channels are paused right now. Refunds, withdrawals and claims still work.",
  Paused: "New sessions and channels are paused right now. Refunds, withdrawals and claims still work.",
  ReentrancyGuardReentrantCall: "The contract refused a nested call.",
  OwnableUnauthorizedAccount: "Only the governor can do this.",
  Unauthorized: "This wallet is not allowed to do that.",
  NotAuthorized: "This wallet is not allowed to do that.",
  AlreadyClaimed: "This was already claimed.",
  AlreadyRegistered: "This address is already registered.",
  AlreadySettled: "This was already settled.",
  BadOperator: "That address cannot be a mining key. Use the address of a separate wallet that is not a contract.",
  OperatorInUse: "This mining key already works for one of your miner accounts.",
  OnlyOwner: "Only the wallet that owns this miner account can do this.",
  StakeIsWaiting: "The miner has not registered yet, so there are no earnings to pay out.",
  NoStakeWaiting: "No stake is waiting for the miner. Its owner has to stake again first.",
  AlreadyEarned: "This channel already holds earnings, so it cannot be given back.",
  GasNotSent: "The mining key could not receive the network fees.",
  BadEndpoint: "The endpoint must be an https address of 200 characters or fewer.",
  BadHashlock: "The hash lock is not valid.",
  BadProof: "The proof does not match what is recorded on-chain.",
  BadRecipient: "The recipient address is not valid.",
  BadTimeout: "The timeout is outside the allowed range.",
  Banned: "This miner was banned after a fraud verdict and cannot register again.",
  ChallengeWindowOver: "The challenge window has closed, so this work can no longer be disputed.",
  DeadlineNotReached: "The deadline has not passed yet.",
  DisputeOpen: "A dispute is open. This has to wait until it is resolved.",
  ExposureExceeded: "The miner has as much open work as its stake allows. Pick another miner or a smaller amount.",
  HardTierUnavailable: "Attested hardware is not offered on this network.",
  InsufficientStake: "The stake is too low for this.",
  KeyInUse: "That signing key already belongs to another verifier.",
  ModelNotServed: "This miner does not serve that model.",
  NotActive: "This is only possible while registered and active.",
  NotActiveMiner: "Only an active miner can do this.",
  NotClaimableYet: "The review period for this has not ended yet.",
  NotEnoughUnits: "There are not enough units left.",
  NothingPending: "There is nothing waiting to be withdrawn.",
  OnlyMiner: "Only the miner can do this.",
  OnlyVerifier: "Only a verifier can do this.",
  OpenWorkRemaining: "Some work is still inside its challenge window. The stake stays locked until that ends.",
  OverBudget: "This is more than the spending limit allows.",
  QuorumNotReached: "There are not enough verifier signatures.",
  RootIsCancelled: "This epoch's reward list was cancelled.",
  SaleClosed: "These units are no longer on sale.",
  StakeTooLow: "The stake is too low for the declared capacity.",
  StillLocked: "The waiting period has not ended yet.",
  Suspended: "This miner is suspended while a fraud verdict is pending.",
  TimedOut: "The time limit for this has passed.",
  TokenDenied: "This token is on the deny list and cannot be used.",
  TokenNotAllowed: "This token cannot be used in deals here.",
  WrongPreimage: "That secret does not match the hash lock.",
  AllowanceExpired: "The permission you signed has expired. Try again.",
  CurveGraduated: "The opening curve just sold out. Trading comes back when the pool opens.",
  SlippageExceeded: "The price moved past your slippage limit. Nothing was traded. Try again.",
  TransactionDeadlinePassed: "The trade waited too long and was cancelled. Try again.",
  V4TooLittleReceived: "The price moved past your slippage limit. Nothing was traded. Try again.",
  ZeroAmount: "The amount must be more than zero.",
  InvalidSignature: "The signature does not match the expected signer.",
  BadSignature: "The signature does not match the expected signer.",
};

const spellOut = (name: string) => {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase();
  return `The contract refused: ${words}.`;
};
const fromName = (name: string) => sentences[name] ?? spellOut(name);

/** Turns wallet, network and revert errors into one plain sentence. `abis` help decode errors raised by nested contracts. */
export function explainError(error: unknown, abis: readonly Abi[] = []): string {
  if (error instanceof BaseError) {
    const rejected = error.walk((e) => e instanceof UserRejectedRequestError || (e as { code?: number }).code === 4001);
    if (rejected) return "You rejected the request in your wallet. Nothing was sent.";
    const reverted = error.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError) {
      if (reverted.data?.errorName === "Error" || reverted.data?.errorName === "Panic") return asSentence(reverted.reason ?? "the call would fail");
      if (reverted.data?.errorName) return fromName(reverted.data.errorName);
      const data = reverted.raw ?? (reverted.signature as Hex | undefined);
      if (data) for (const abi of [erc20Errors, ...abis]) {
        try {
          return fromName(decodeErrorResult({ abi: abi as Abi, data }).errorName);
        } catch {
          // not in this ABI
        }
      }
      if (reverted.reason) return asSentence(reverted.reason);
      return "The contract refused this call and gave no reason.";
    }
    const text = `${error.shortMessage} ${error.details ?? ""}`;
    if (/insufficient funds|exceeds the balance/i.test(text)) return "This wallet does not have enough for the network cost.";
    if (/user rejected|user denied/i.test(text)) return "You rejected the request in your wallet. Nothing was sent.";
    if (/HTTP request failed|fetch failed|timed out|took too long/i.test(text)) return "The network did not answer. Check your connection and try again.";
    return asSentence(error.shortMessage);
  }
  if ((error as { code?: number } | null)?.code === 4001) return "You rejected the request in your wallet. Nothing was sent.";
  if (error instanceof Error) return asSentence(error.message);
  return "Something went wrong and no reason was given.";
}
function asSentence(text: string) {
  const t = text.trim().split("\n")[0] ?? "";
  return t ? t[0]!.toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? "" : ".") : "Something went wrong and no reason was given.";
}
