import {
  bigint, boolean, customType, index, integer, jsonb, pgTable, pgView, primaryKey, text,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Everything below except `tokenFunders`, `probes` and `epochDocuments` is derived from `events` and can be rebuilt at any time.
 * `seq` = blockNumber * 1e6 + logIndex: one monotone key used for ordering and cursors.
 * Hex values are stored lower-case. uint256 values use numeric(78,0) and are read as decimal strings.
 */
const u256 = customType<{ data: string; driverData: string }>({
  dataType: () => "numeric(78,0)",
  fromDriver: (v) => String(v),
});
const hex = (name: string) => text(name).$type<`0x${string}`>();
const num = (name: string) => bigint(name, { mode: "number" });

export const syncState = pgTable("sync_state", {
  id: integer("id").primaryKey(),
  chainId: integer("chain_id").notNull(),
  deploymentKey: text("deployment_key").notNull(),
  startBlock: num("start_block").notNull(),
  indexedBlock: num("indexed_block").notNull(),
  indexedAt: num("indexed_at").notNull(),
  confirmedBlock: num("confirmed_block").notNull(),
  confirmedAt: num("confirmed_at").notNull(),
  projectionVersion: integer("projection_version").notNull(),
  reorgs: integer("reorgs").notNull().default(0),
});

/** Hash of every processed range head and of every block that holds one of our events. */
export const blocks = pgTable("blocks", {
  number: num("number").primaryKey(),
  hash: hex("hash").notNull(),
  timestamp: num("timestamp").notNull(),
});

export type EventArgs = Record<string, string | boolean>;
export const events = pgTable("events", {
  seq: num("seq").primaryKey(),
  blockNumber: num("block_number").notNull(),
  logIndex: integer("log_index").notNull(),
  blockHash: hex("block_hash").notNull(),
  txHash: hex("tx_hash").notNull(),
  at: num("at").notNull(),
  contract: text("contract").notNull(),
  address: hex("address").notNull(),
  name: text("name").notNull(),
  args: jsonb("args").$type<EventArgs>().notNull(),
  workId: hex("work_id"),
  disputeId: hex("dispute_id"),
}, (t) => [
  index("events_work").on(t.workId, t.seq), index("events_dispute").on(t.disputeId, t.seq),
  index("events_name").on(t.contract, t.name, t.seq), index("events_tx").on(t.txHash),
]);

export const miners = pgTable("miners", {
  address: hex("address").primaryKey(),
  endpoint: text("endpoint").notNull(),
  tier: integer("tier").notNull(),
  state: text("state").$type<"Active" | "Unstaking" | "Ejected">().notNull(),
  frozen: boolean("frozen").notNull().default(false),
  suspended: boolean("suspended").notNull().default(false),
  /** Stake fully withdrawn: kept for history, hidden from lists. */
  left: boolean("left_network").notNull().default(false),
  stake: u256("stake").notNull(),
  capacityGn: u256("capacity_gn").notNull(),
  load: u256("load").notNull().default("0"),
  lastSeen: num("last_seen"),
  registeredAt: num("registered_at").notNull(),
  withdrawableAt: num("withdrawable_at"),
  seq: num("seq").notNull(),
}, (t) => [index("miners_seq").on(t.seq)]);

export const models = pgTable("models", {
  miner: hex("miner").notNull(),
  modelHash: hex("model_hash").notNull(),
  modelId: text("model_id").notNull(),
  priceInPerM: u256("price_in_per_m").notNull(),
  priceOutPerM: u256("price_out_per_m").notNull(),
  active: boolean("active").notNull(),
  seq: num("seq").notNull(),
}, (t) => [primaryKey({ columns: [t.miner, t.modelHash] }), index("models_hash").on(t.modelHash)]);

export const verifiers = pgTable("verifiers", {
  address: hex("address").primaryKey(),
  signingKey: hex("signing_key").notNull(),
  stake: u256("stake").notNull(),
  approved: boolean("approved").notNull().default(false),
  /** Approval may come before registration. */
  registered: boolean("registered").notNull().default(false),
  unstaking: boolean("unstaking").notNull().default(false),
  registeredAt: num("registered_at").notNull(),
  feesClaimed: u256("fees_claimed").notNull().default("0"),
  seq: num("seq").notNull(),
});

export type WorkStatus = "Requested" | "Accepted" | "Submitted" | "Settled" | "Refunded" | "Cancelled" | "Open" | "Closing";
/** Sessions and channels share one table; the `sessions` and `channels` views split it again. */
export const works = pgTable("works", {
  id: hex("id").primaryKey(),
  kind: text("kind").$type<"session" | "channel">().notNull(),
  agent: hex("agent").notNull(),
  signer: hex("signer").notNull(),
  miner: hex("miner"),
  preferredMiner: hex("preferred_miner"),
  modelHash: hex("model_hash").notNull(),
  status: text("status").$type<WorkStatus>().notNull(),
  /** Session fee, or the amount owed so far on a channel. */
  amount: u256("amount").notNull(),
  deposit: u256("deposit"),
  flops: u256("flops").notNull().default("0"),
  maxLatencyMs: num("max_latency_ms"),
  confidential: boolean("confidential").notNull().default(false),
  requestCommitment: hex("request_commitment"),
  acceptDeadline: num("accept_deadline"),
  acceptedAt: num("accepted_at"),
  submittedAt: num("submitted_at"),
  expiry: num("expiry"),
  challengeEndsAt: num("challenge_ends_at"),
  settledAt: num("settled_at"),
  refunded: u256("refunded"),
  minerFault: boolean("miner_fault").notNull().default(false),
  createdAt: num("created_at").notNull(),
  seq: num("seq").notNull(),
}, (t) => [
  index("works_seq").on(t.seq), index("works_agent").on(t.agent, t.seq), index("works_signer").on(t.signer),
  index("works_miner").on(t.miner, t.seq), index("works_status").on(t.status, t.seq),
]);
export const sessions = pgView("sessions").as((q) => q.select().from(works).where(sql`${works.kind} = 'session'`));
export const channels = pgView("channels").as((q) => q.select().from(works).where(sql`${works.kind} = 'channel'`));

/** SpendVault spends per work: the delegate is the signer of a session posted through the vault. */
export const delegateSpends = pgTable("delegate_spends", {
  workId: hex("work_id").primaryKey(),
  owner: hex("owner").notNull(),
  delegate: hex("delegate").notNull(),
  amount: u256("amount").notNull(),
});

export const proofs = pgTable("proofs", {
  workId: hex("work_id").primaryKey(),
  miner: hex("miner").notNull(),
  agent: hex("agent").notNull(),
  transcriptRoot: hex("transcript_root").notNull(),
  fingerprintCommitment: hex("fingerprint_commitment").notNull(),
  evidenceHash: hex("evidence_hash").notNull(),
  turns: num("turns").notNull(),
  inputTokens: u256("input_tokens").notNull(),
  outputTokens: u256("output_tokens").notNull(),
  flopsUsed: u256("flops_used").notNull(),
  submittedAt: num("submitted_at").notNull(),
  challengeDeadline: num("challenge_deadline").notNull(),
  coSigned: boolean("co_signed").notNull(),
  isChannel: boolean("is_channel").notNull(),
  seq: num("seq").notNull(),
}, (t) => [index("proofs_miner").on(t.miner), index("proofs_deadline").on(t.challengeDeadline)]);

export const evidence = pgTable("evidence", {
  workId: hex("work_id").primaryKey(),
  hash: hex("hash"),
  miner: hex("miner"),
  requestedDeadline: num("requested_deadline"),
  unavailable: boolean("unavailable").notNull().default(false),
});
export const attestations = pgTable("evidence_attestations", {
  workId: hex("work_id").notNull(),
  verifier: hex("verifier").notNull(),
  at: num("at").notNull(),
}, (t) => [primaryKey({ columns: [t.workId, t.verifier] })]);

export const payments = pgTable("payments", {
  workId: hex("work_id").primaryKey(),
  miner: hex("miner").notNull(),
  agent: hex("agent").notNull(),
  gross: u256("gross").notNull(),
  minerShare: u256("miner_share").notNull(),
  auditShare: u256("audit_share").notNull(),
  networkShare: u256("network_share").notNull(),
  releasableAt: num("releasable_at").notNull(),
  frozen: boolean("frozen").notNull().default(false),
  withdrawn: boolean("withdrawn").notNull().default(false),
  refunded: u256("refunded"),
  clearedEarly: boolean("cleared_early").notNull().default(false),
  /** The miner's stake exposure for this work has been returned. */
  exposureReleased: boolean("exposure_released").notNull().default(false),
  splitAt: num("split_at").notNull(),
  seq: num("seq").notNull(),
}, (t) => [index("payments_miner").on(t.miner), index("payments_agent").on(t.agent)]);

export const audits = pgTable("audits", {
  seq: num("seq").primaryKey(),
  workId: hex("work_id").notNull(),
  turnIndex: num("turn_index").notNull(),
  pass: boolean("pass").notNull(),
  evidenceHash: hex("evidence_hash").notNull(),
  reason: text("reason").notNull(),
  operatorAdjudicated: boolean("operator_adjudicated").notNull(),
  at: num("at").notNull(),
  txHash: hex("tx_hash").notNull(),
}, (t) => [index("audits_work").on(t.workId)]);

export type DisputeStatusName = "AwaitingResponse" | "Bisecting" | "AwaitingVerdict" | "VerdictPending" | "Resolved";
export type VerdictName = "None" | "Fraud" | "Frivolous";
export const disputes = pgTable("disputes", {
  id: hex("id").primaryKey(),
  workId: hex("work_id").notNull(),
  challenger: hex("challenger").notNull(),
  miner: hex("miner").notNull(),
  turnIndex: num("turn_index").notNull(),
  claim: integer("claim").notNull(),
  status: text("status").$type<DisputeStatusName>().notNull(),
  verdict: text("verdict").$type<VerdictName>().notNull().default("None"),
  bond: u256("bond").notNull(),
  openedAt: num("opened_at").notNull(),
  deadline: num("deadline").notNull(),
  verdictAt: num("verdict_at"),
  executableAt: num("executable_at"),
  evidenceHash: hex("evidence_hash"),
  reason: text("reason"),
  operatorAdjudicated: boolean("operator_adjudicated"),
  lo: num("lo").notNull(),
  hi: num("hi").notNull(),
  slashed: u256("slashed"),
  refunded: u256("refunded"),
  bounty: u256("bounty"),
  resolvedAt: num("resolved_at"),
  overturned: jsonb("overturned").$type<{ reason: string; verdict: string; at: number }>(),
  seq: num("seq").notNull(),
}, (t) => [index("disputes_work").on(t.workId), index("disputes_miner").on(t.miner), index("disputes_status").on(t.status)]);

export const slashes = pgTable("slashes", {
  seq: num("seq").primaryKey(),
  miner: hex("miner").notNull(),
  workId: hex("work_id").notNull(),
  amount: u256("amount").notNull(),
  liveness: boolean("liveness").notNull(),
  at: num("at").notNull(),
  txHash: hex("tx_hash").notNull(),
}, (t) => [index("slashes_miner").on(t.miner)]);

export const stakes = pgTable("stakes", {
  account: hex("account").primaryKey(),
  staked: u256("staked").notNull().default("0"),
  pending: u256("pending").notNull().default("0"),
  withdrawableAt: num("withdrawable_at"),
  claimed: u256("claimed").notNull().default("0"),
});

export const releases = pgTable("reward_releases", {
  seq: num("seq").primaryKey(),
  amount: u256("amount").notNull(),
  toStakers: u256("to_stakers").notNull(),
  toEpochs: u256("to_epochs").notNull(),
  era: integer("era").notNull(),
  at: num("at").notNull(),
});
export const epochs = pgTable("epochs", {
  epoch: num("epoch").primaryKey(),
  root: hex("root").notNull(),
  total: u256("total").notNull(),
  uri: text("uri").notNull(),
  postedAt: num("posted_at").notNull(),
  claimableAt: num("claimable_at").notNull(),
  cancelled: boolean("cancelled").notNull().default(false),
  cancelReason: text("cancel_reason"),
  claimedTotal: u256("claimed_total").notNull().default("0"),
});
export const claims = pgTable("claims", {
  epoch: num("epoch").notNull(),
  account: hex("account").notNull(),
  amount: u256("amount").notNull(),
  at: num("at").notNull(),
}, (t) => [primaryKey({ columns: [t.epoch, t.account] })]);

export const units = pgTable("units", {
  id: u256("id").primaryKey(),
  miner: hex("miner").notNull(),
  modelHash: hex("model_hash").notNull(),
  flopsPerHour: u256("flops_per_hour").notNull(),
  start: num("start").notNull(),
  end: num("end").notNull(),
  pricePerUnit: u256("price_per_unit").notNull(),
  bondPerUnit: u256("bond_per_unit").notNull(),
  unitsTotal: u256("units_total").notNull(),
  unitsSold: u256("units_sold").notNull().default("0"),
  cancelledUnits: u256("cancelled_units").notNull().default("0"),
  seq: num("seq").notNull(),
});
export const holdings = pgTable("unit_holdings", {
  id: u256("id").notNull(),
  account: hex("account").notNull(),
  units: u256("units").notNull(),
}, (t) => [primaryKey({ columns: [t.id, t.account] }), index("holdings_account").on(t.account)]);
export const redemptions = pgTable("redemptions", {
  redemptionId: hex("redemption_id").primaryKey(),
  id: u256("id").notNull(),
  holder: hex("holder").notNull(),
  units: u256("units").notNull(),
  requestCommitment: hex("request_commitment").notNull(),
  deliverBy: num("deliver_by").notNull(),
  state: text("state").$type<"open" | "proven" | "delivered" | "failed">().notNull(),
  workId: hex("work_id"),
  seq: num("seq").notNull(),
}, (t) => [index("redemptions_holder").on(t.holder)]);

export const deals = pgTable("deals", {
  id: hex("id").primaryKey(),
  sender: hex("sender").notNull(),
  recipient: hex("recipient").notNull(),
  token: hex("token").notNull(),
  amount: u256("amount").notNull(),
  hashlock: hex("hashlock").notNull(),
  timeout: num("timeout").notNull(),
  state: text("state").$type<"locked" | "claimed" | "refunded">().notNull(),
  preimage: hex("preimage"),
  createdAt: num("created_at").notNull(),
  seq: num("seq").notNull(),
}, (t) => [index("deals_seq").on(t.seq), index("deals_sender").on(t.sender), index("deals_recipient").on(t.recipient)]);

/** First incoming transfer of the network token, used by the common-control heuristics for rewards. Kept by the indexer itself, not rebuilt. */
export const tokenFunders = pgTable("token_funders", {
  account: hex("account").primaryKey(),
  funder: hex("funder").notNull(),
  seq: num("seq").notNull(),
});

/** Off-chain: last answer of a miner's own GET /info. Not derived from events; survives a rebuild. */
export type ProbeModel = { modelId: string; modelHash: string; contextLength: number | null; toolCalls: boolean | null };
export const probes = pgTable("miner_probes", {
  address: hex("address").primaryKey(),
  endpoint: text("endpoint").notNull(),
  demo: boolean("demo").notNull().default(false),
  demoLabel: text("demo_label"),
  models: jsonb("models").$type<ProbeModel[]>().notNull().default([]),
  lastSeen: num("last_seen"),
  checkedAt: num("checked_at").notNull(),
  error: text("error"),
});

/** Off-chain: epoch allocation files, checked against their Merkle root before they are stored. */
export const epochDocuments = pgTable("epoch_documents", {
  epoch: num("epoch").notNull(),
  root: hex("root").notNull(),
  document: jsonb("document").$type<unknown>().notNull(),
  createdAt: num("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.epoch, t.root] })]);

/** Off-chain: first sender of gas to an account, looked up through a block explorer when one is configured. */
export const gasFunders = pgTable("gas_funders", {
  account: hex("account").primaryKey(),
  funder: hex("funder"),
  checkedAt: num("checked_at").notNull(),
});

/** Tables that are emptied and replayed when projections are rebuilt. */
export const projectionTables = [
  miners, models, verifiers, works, delegateSpends, proofs, evidence, attestations, payments, audits, disputes, slashes,
  stakes, releases, epochs, claims, units, holdings, redemptions, deals, tokenFunders,
] as const;
