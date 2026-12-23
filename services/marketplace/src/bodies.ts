import { type Hex, type SignedMessage } from "@infer/protocol";
import { z } from "zod";

const MAX_U256 = 2n ** 256n - 1n;
export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be an address").transform((v) => v.toLowerCase() as Hex);
export const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be 32 bytes of hex").transform((v) => v.toLowerCase() as Hex);
const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/, "must be a decimal integer").refine((v) => /^\d+$/.test(v) && BigInt(v) <= MAX_U256, "is too large");
const positive = uint.refine((v) => v !== "0", "must be more than zero");

// Text is stored and shown as signed, so it is checked and never changed.
const clean = (v: string) => v.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
const prose = (max: number) => z.string().max(max).refine(clean, "has characters that cannot be shown");
/** One line, without the direction overrides that make a name read as another one. */
const line = (max: number) =>
  prose(max).refine((v) => !/[\r\n\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(v), "must be one line without direction marks");
const filled = (s: z.ZodString) => s.refine((v) => v.trim() !== "", "must not be empty");

const payment = z.strictObject({ kind: z.enum(["session", "channel", "deal"]), ref: hash });
export const bodies = {
  chat: z.strictObject({ text: filled(prose(2000)) }),
  room: z.strictObject({ name: filled(line(60)), topic: line(200), private: z.boolean() }),
  invite: z.strictObject({ address }),
  profile: z.strictObject({ name: filled(line(60)), bio: prose(500) }),
  job: z.strictObject({ title: filled(line(120)), description: filled(prose(4000)), budget: positive, token: address }),
  bid: z.strictObject({ jobId: hash, amount: positive, note: prose(1000) }),
  bid_accept: z.strictObject({ jobId: hash, bidId: hash }),
  job_done: z.union([z.strictObject({ jobId: hash, payment }), z.strictObject({ jobId: hash, cancelled: z.literal(true) })]),
  // HashlockEscrow accepts locks of at most 30 days.
  deal_offer: z.strictObject({ token: address, amount: positive, hashlock: hash, timeoutHours: z.number().int().min(1).max(720), note: prose(500) }),
  deal_accept: z.strictObject({ offerId: hash, dealId: hash }),
  report: z.strictObject({ messageId: hash, reason: filled(prose(500)) }),
} satisfies Record<SignedMessage["kind"], z.ZodType>;
export type Kind = SignedMessage["kind"];
export type BodyOf<K extends Kind> = z.output<(typeof bodies)[K]>;

export const moderationBody = z.strictObject({
  action: z.enum(["block", "unblock", "remove_message", "restore_message"]), target: z.union([address, hash]), reason: filled(prose(500)),
}).refine((b) => (b.action === "block" || b.action === "unblock") === (b.target.length === 42), { path: ["target"], message: "must be an address to block, or a message id to remove" });

/** What every signed envelope has in common. `body` is kept as received, because the signature covers it. */
export const envelope = z.object({
  id: z.string().optional(), roomId: hash, author: address, kind: z.string().max(32), body: z.record(z.string(), z.unknown()), nonce: uint,
  sentAt: z.number().int().nonnegative(), signature: z.string().regex(/^0x([0-9a-fA-F]{2}){1,4096}$/, "must be hex").transform((v) => v as Hex),
});
export type Envelope = z.output<typeof envelope>;
export const isKind = (k: string): k is Kind => Object.hasOwn(bodies, k);
