import type { Hex } from "@infer/protocol";
import { bigint, bigserial, boolean, index, integer, jsonb, numeric, pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";

const hex = (name: string) => text(name).$type<Hex>();
const unix = (name: string) => bigint(name, { mode: "number" });
const amount = (name: string) => numeric(name, { precision: 78, scale: 0 });

/** Every accepted message, exactly as signed. The id is the EIP-712 digest, and what a message creates (room, job, bid) shares it. */
export const messages = pgTable("market_messages", {
  id: hex("id").primaryKey(),
  seq: bigserial("seq", { mode: "number" }).notNull(),
  roomId: hex("room_id").notNull(),
  author: hex("author").notNull(),
  kind: text("kind").notNull(),
  body: jsonb("body").$type<Record<string, unknown>>().notNull(),
  nonce: amount("nonce").notNull(),
  sentAt: unix("sent_at").notNull(),
  signature: hex("signature").notNull(),
  receivedAt: unix("received_at").notNull(),
  removed: boolean("removed").notNull().default(false),
}, (t) => [
  uniqueIndex("market_messages_author_nonce").on(t.author, t.nonce),
  index("market_messages_room").on(t.roomId, t.seq),
  index("market_messages_recent").on(t.author, t.receivedAt),
]);

export const rooms = pgTable("market_rooms", {
  id: hex("id").primaryKey(), seq: unix("seq").notNull(), name: text("name").notNull(), topic: text("topic").notNull(),
  private: boolean("private").notNull(), createdBy: hex("created_by").notNull(), createdAt: unix("created_at").notNull(),
}, (t) => [index("market_rooms_seq").on(t.seq)]);

export const members = pgTable("market_members", {
  roomId: hex("room_id").notNull(), address: hex("address").notNull(), since: unix("since").notNull(),
}, (t) => [primaryKey({ columns: [t.roomId, t.address] })]);

export const profiles = pgTable("market_profiles", {
  address: hex("address").primaryKey(), messageId: hex("message_id").notNull(), name: text("name").notNull(), bio: text("bio").notNull(),
  nonce: amount("nonce").notNull(), sentAt: unix("sent_at").notNull(), createdAt: unix("created_at").notNull(),
});

export const jobs = pgTable("market_jobs", {
  id: hex("id").primaryKey(), seq: unix("seq").notNull(), roomId: hex("room_id").notNull(), poster: hex("poster").notNull(),
  title: text("title").notNull(), description: text("description").notNull(), budget: amount("budget").notNull(), token: hex("token").notNull(),
  status: text("status").$type<"open" | "assigned" | "done" | "cancelled">().notNull().default("open"), acceptedBid: hex("accepted_bid"),
  paymentKind: text("payment_kind").$type<"session" | "channel" | "deal">(), paymentRef: hex("payment_ref"), createdAt: unix("created_at").notNull(),
}, (t) => [index("market_jobs_seq").on(t.seq), uniqueIndex("market_jobs_payment").on(t.paymentRef)]);

export const bids = pgTable("market_bids", {
  id: hex("id").primaryKey(), jobId: hex("job_id").notNull(), bidder: hex("bidder").notNull(), amount: amount("amount").notNull(),
  note: text("note").notNull(), createdAt: unix("created_at").notNull(),
}, (t) => [index("market_bids_job").on(t.jobId)]);

/** One hashlock, one offer: a secret that opens two locks would let its owner take both. */
export const offers = pgTable("market_offers", {
  id: hex("id").primaryKey(), roomId: hex("room_id").notNull(), author: hex("author").notNull(), token: hex("token").notNull(),
  amount: amount("amount").notNull(), hashlock: hex("hashlock").notNull(), timeoutHours: integer("timeout_hours").notNull(),
  dealId: hex("deal_id"), acceptedBy: hex("accepted_by"),
}, (t) => [uniqueIndex("market_offers_hashlock").on(t.hashlock), uniqueIndex("market_offers_deal").on(t.dealId)]);

export const reports = pgTable("market_reports", {
  id: hex("id").primaryKey(), seq: unix("seq").notNull(), messageId: hex("message_id").notNull(), reporter: hex("reporter").notNull(),
  reason: text("reason").notNull(), createdAt: unix("created_at").notNull(),
}, (t) => [index("market_reports_seq").on(t.seq), uniqueIndex("market_reports_once").on(t.messageId, t.reporter)]);

export const blocked = pgTable("market_blocked", { address: hex("address").primaryKey(), reason: text("reason").notNull(), since: unix("since").notNull() });

/** Signed operator actions, append-only. */
export const moderation = pgTable("market_moderation", {
  id: hex("id").primaryKey(), seq: bigserial("seq", { mode: "number" }).notNull(), moderator: hex("moderator").notNull(), action: text("action").notNull(),
  target: hex("target").notNull(), reason: text("reason").notNull(), nonce: amount("nonce").notNull(), sentAt: unix("sent_at").notNull(), signature: hex("signature").notNull(),
}, (t) => [uniqueIndex("market_moderation_nonce").on(t.moderator, t.nonce)]);
