import { abis } from "@infer/protocol";
import { BaseError, decodeErrorResult, formatUnits, type Hex } from "viem";

type AbiError = { type: "error"; name: string; inputs: readonly { type: string }[] };
/** Every custom error of every contract, so an error bubbling up from a nested call is still understood. */
const allErrors: AbiError[] = (() => {
  const seen = new Set<string>();
  const out: AbiError[] = [];
  for (const abi of Object.values(abis))
    for (const item of abi as readonly { type: string }[]) {
      if (item.type !== "error") continue;
      const e = item as AbiError;
      const key = `${e.name}(${e.inputs.map((i) => i.type).join()})`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(e);
      }
    }
  return out;
})();

type Args = readonly unknown[];
const amount = (x: unknown) => trim(formatUnits(BigInt(x as bigint), 18));
const trim = (s: string) => (s.includes(".") ? s.replace(/(\.\d{0,4})\d*$/, "$1").replace(/\.?0*$/, "") : s);
const when = (x: unknown) => new Date(Number(x) * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");

const sentences: Record<string, string | ((a: Args) => string)> = {
  AcceptDeadlinePassed: "The time to accept this session has passed.",
  AlreadyClaimed: "This was already claimed.",
  AlreadyRegistered: "This address is already registered.",
  AlreadySettled: "This is already settled.",
  AlreadyWired: "This contract is already set up.",
  BadChannel: "This channel does not belong to the call.",
  BadEndpoint: "The endpoint address is empty or too long.",
  BadExpiry: "The expiry is in the past or too far in the future.",
  BadHashlock: "The hash lock is empty.",
  BadProof: "The Merkle proof does not match the recorded root.",
  BadRecipient: "This recipient cannot be used.",
  BadRequest: "The request has a missing or invalid field.",
  BadResult: "The work result is incomplete or does not match the signed state.",
  BadSignature: "The signature is not valid for this action.",
  BadTimeout: "The timeout is too short or too long.",
  BadWindow: "The start and end times are not allowed. A reservation lasts at most 30 days.",
  BisectionNotAllowed: "This dispute cannot be narrowed down any further.",
  Banned: "This address was ejected and cannot take part again.",
  ChallengeRunning: (a) => `The challenge period is still running until ${when(a[0])}.`,
  ChannelWork: "Channel work cannot be cleared early.",
  ChallengeWindowOver: "The challenge window for this work has ended.",
  ConfirmWindowOpen: (a) => `The buyer can still confirm until ${when(a[0])}. Anyone can finalise after that.`,
  DeadlineNotReached: (a) => `The deadline is ${when(a[0])}. Try again after it.`,
  DelegateNotActive: "This session key is not active. It was revoked, has expired or was never set up.",
  DeliveryStillPossible: (a) => `The miner can still deliver until ${when(a[0])}.`,
  DisputeOpen: "A dispute is open for this work.",
  ERC20InsufficientAllowance: (a) => `The contract may move ${amount(a[1])} tokens but needs ${amount(a[2])}. Approve the amount first.`,
  ERC20InsufficientBalance: (a) => `The wallet holds ${amount(a[1])} tokens but needs ${amount(a[2])}.`,
  EmptyReason: "A reason is required.",
  EnforcedPause: "New work is paused right now. Refunds and withdrawals still work.",
  ExceedsDeposit: (a) => `The signed amount (${amount(a[0])}) is larger than the channel deposit (${amount(a[1])}).`,
  ExposureExceeded: "This miner already has as much open work as its stake covers. Try a smaller fee or another miner.",
  Halted: "Verdicts are halted right now. Answers, refunds and withdrawals still work.",
  HardTierRequired: "A confidential session needs a miner of the hardware tier.",
  HardTierUnavailable: "The hardware tier is not available, because no attestation check exists yet.",
  InsufficientBalance: (a) => `The balance is ${amount(a[0])} tokens but ${amount(a[1])} are needed.`,
  InsufficientStake: "The stake is too small for this action.",
  InvalidSignature: "A signature is not valid for this action.",
  MinerNotAllowed: "The spend limits do not allow this miner.",
  ModelNotAllowed: "The spend limits do not allow this model.",
  ModelNotServed: "This miner does not serve the model, or is not active.",
  NewWorkIsPaused: "New work is paused right now. Refunds, closes and withdrawals still work.",
  NotApproved: "This verifier is not approved yet.",
  NotActiveMiner: "This address is not an active miner.",
  NotClaimableYet: "These rewards cannot be claimed yet. The review period is still running.",
  NotDelegateChannel: "This session key did not open that channel.",
  NotEnoughUnits: "Not enough units are left.",
  NotExpired: "The channel has not expired yet.",
  NotLocked: "This deal is not open any more.",
  NotPreferredMiner: "The session was requested from a different miner.",
  NotRegistered: "This address is not registered.",
  NotProven: "No delivery is recorded for this redemption.",
  NotReleasable: "The payment is still held for the challenge window or by a dispute.",
  NotTimedOut: "The deadline has not passed yet.",
  NotUnstaking: "Request the unstake first.",
  OnlyMiner: "Only the miner can do this.",
  OpenWorkRemaining: "There is still open work. Finish or release it first.",
  OutsideWindow: "The reservation is not running at this time.",
  OverBudget: "This is more than the budget allows.",
  OverChannelCap: (a) => `The channel would hold ${amount(a[0])} tokens, more than the limit of ${amount(a[1])} per channel.`,
  OverDayCap: (a) => `This would bring spending today to ${amount(a[0])} tokens. The daily limit is ${amount(a[1])}.`,
  OverTotalBudget: (a) => `This would bring total spending to ${amount(a[0])} tokens. The budget is ${amount(a[1])}.`,
  OwnableUnauthorizedAccount: "Only the contract owner can do this.",
  QuorumNotReached: "Not enough valid verifier signatures.",
  RootIsCancelled: "The rewards for this day were cancelled.",
  SaleClosed: "The sale for this reservation has ended.",
  SignerMustBeKey: "Channels need an ordinary wallet or session key. A contract wallet can delegate to a session key through the spend vault.",
  SigningKeyIsContract: "The signing key must be an ordinary key, not a contract.",
  StakeTooLow: (a) => `The stake would be ${amount(a[0])} tokens. At least ${amount(a[1])} are needed.`,
  StaleState: "The contract already holds the same or a newer state.",
  StillChallengeable: (a) => `The delivery can still be disputed until ${when(a[0])}.`,
  StillLocked: (a) => `The stake is locked until ${when(a[0])}.`,
  SubmissionLate: "The deadline of this session has passed, so it can no longer be handed back.",
  Suspended: "This miner is suspended while a dispute is decided.",
  TimedOut: "The deal has timed out. The sender can take the funds back.",
  TokenDenied: "This token is on the deny list.",
  TokenNotAllowed: "This token is not supported.",
  TransferDelta: "The token moved a different amount than asked. Tokens with transfer fees are not supported.",
  Unauthorized: "This address may not do this.",
  UnknownModel: "This miner does not list the model.",
  UnknownWork: "No session or channel exists with this id.",
  WrongWork: "This session does not match the redemption: it needs the same buyer, model and request, and enough compute.",
  WrongPreimage: "The secret does not match the hash lock.",
  WrongStatus: "This step is not possible in the current state. Refresh and check the status.",
  ZeroAddress: "An address is missing.",
  ZeroAmount: "The amount must be larger than zero.",
  ZeroValue: "A value is missing or zero.",
};
/** "MinerNotReady" -> "Miner not ready." */
const humanise = (name: string) => {
  const words = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase();
  return `${words[0]!.toUpperCase()}${words.slice(1)}.`;
};

export type DecodedError = { message: string; name: string | null; args: readonly unknown[]; rejectedByUser: boolean };

function revertData(e: unknown): Hex | null {
  const seen = new Set<unknown>();
  let cur: unknown = e;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const o = cur as { raw?: unknown; data?: unknown; cause?: unknown };
    for (const d of [o.raw, o.data, (o.data as { data?: unknown } | undefined)?.data]) if (typeof d === "string" && /^0x[0-9a-fA-F]{8,}$/.test(d)) return d as Hex;
    cur = o.cause;
  }
  return null;
}

/** Turns any error thrown by this SDK, viem or a wallet into one plain sentence. */
export function decodeError(e: unknown): DecodedError {
  const plain = (message: string, rejectedByUser = false): DecodedError => ({ message, name: null, args: [], rejectedByUser });
  if (e instanceof InferError) return { message: e.message, name: e.code, args: [], rejectedByUser: false };
  const data = revertData(e);
  if (data) {
    try {
      const d = decodeErrorResult({ abi: [...allErrors], data }) as { errorName: string; args?: readonly unknown[] };
      const args = d.args ?? [];
      if (d.errorName === "Error") return { message: String(args[0]), name: "Error", args, rejectedByUser: false };
      const s = sentences[d.errorName];
      return { message: typeof s === "function" ? s(args) : (s ?? humanise(d.errorName)), name: d.errorName, args, rejectedByUser: false };
    } catch {
      return plain(`The contract refused the call (${data.slice(0, 10)}).`);
    }
  }
  if (e instanceof BaseError) {
    const names = new Set<string>();
    e.walk((x) => (names.add((x as Error).name), false));
    if (names.has("UserRejectedRequestError")) return plain("You rejected the request in the wallet.", true);
    if (names.has("InsufficientFundsError") || /insufficient funds/i.test(e.message)) return plain("The wallet does not have enough ETH to pay for gas.");
    if (names.has("HttpRequestError") || names.has("TimeoutError") || names.has("WebSocketRequestError")) return plain("The network node did not answer. Check the connection and try again.");
    if (names.has("ChainMismatchError")) return plain("The wallet is connected to a different network.");
    return plain(e.shortMessage);
  }
  return plain(e instanceof Error ? e.message : String(e));
}

/** Errors raised by the SDK itself. `code` is stable. */
export class InferError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "InferError";
  }
}
/** The miner's bookkeeping was wrong, so nothing was signed. */
export class TurnRefusedError extends InferError {
  constructor(readonly problems: string[]) {
    super("turn_refused", `The turn was not accepted and nothing was signed: ${problems.join("; ")}`);
    this.name = "TurnRefusedError";
  }
}
export class HttpStatusError extends InferError {
  constructor(readonly status: number, code: string, message: string, readonly body: unknown) {
    super(code, message, body);
    this.name = "HttpStatusError";
  }
}
