import type { Database } from "@infer/indexer";
import { canonicalHash, marketMessageDigest, ZERO_HASH, type AgentProfile, type Bid, type Hex, type Job, type MarketMessage, type Room, type SignedMessage } from "@infer/protocol";
import { and, asc, count, desc, eq, exists, gt, inArray, isNull, lt, not, notExists, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { bodies, isKind, moderationBody, type BodyOf, type Envelope, type Kind } from "./bodies.js";
import { signedBy, type MarketChain, type PaidWork } from "./chain.js";
import { bad, conflict, forbidden, MarketError, missing } from "./errors.js";
import * as t from "./schema.js";

const SKEW = 300;
/** A read pass for a private room is signed once per visit and reused when the socket reconnects. */
const PASS_LIFETIME = 24 * 3600;
export const moderationKind = "moderation";

export type StoreOptions = {
  db: Database; chain: MarketChain; moderators: readonly Hex[]; messagesPerMinute: number; now?: () => number;
};
export type Posted = { message: SignedMessage; isPrivate: boolean; job: Job | null; created: boolean };
export type Page<T> = { items: T[]; nextCursor: string | null };
export type Report = { id: Hex; messageId: Hex; reporter: Hex; reason: string; createdAt: number; message: SignedMessage; removed: boolean };

export function createStore({ db, chain, moderators, messagesPerMinute, now = () => Math.floor(Date.now() / 1000) }: StoreOptions) {
  // ---- what readers may see: nothing removed, nothing by a blocked author ----
  const notBlocked = (author: PgColumn) => notExists(db.select({ x: sql`1` }).from(t.blocked).where(eq(t.blocked.address, author)));
  const notRemoved = (id: PgColumn) => notExists(db.select({ x: sql`1` }).from(t.messages).where(and(eq(t.messages.id, id), t.messages.removed)));
  const visible = (id: PgColumn, author: PgColumn) => and(notBlocked(author), notRemoved(id));

  const toMessage = (m: typeof t.messages.$inferSelect): SignedMessage => ({
    id: m.id, roomId: m.roomId, author: m.author, kind: m.kind as Kind, body: m.body, nonce: m.nonce, sentAt: m.sentAt, signature: m.signature,
  });
  const toJob = (j: typeof t.jobs.$inferSelect): Job => ({
    id: j.id, roomId: j.roomId, poster: j.poster, title: j.title, description: j.description, budget: j.budget, token: j.token, status: j.status,
    acceptedBid: j.acceptedBid, payment: j.paymentKind && j.paymentRef ? { kind: j.paymentKind, ref: j.paymentRef } : null, createdAt: j.createdAt,
  });
  const toBid = (b: typeof t.bids.$inferSelect): Bid => ({ id: b.id, jobId: b.jobId, bidder: b.bidder, amount: b.amount, note: b.note, createdAt: b.createdAt });
  const paged = <R extends { seq: number }, T>(rows: R[], limit: number, map: (r: R) => T): Page<T> =>
    ({ items: rows.slice(0, limit).map(map), nextCursor: rows.length > limit ? String(rows[limit - 1]!.seq) : null });

  const isBlocked = async (a: Hex) => (await db.select().from(t.blocked).where(eq(t.blocked.address, a))).length > 0;
  const isMember = async (roomId: Hex, a: Hex) => (await db.select().from(t.members).where(and(eq(t.members.roomId, roomId), eq(t.members.address, a)))).length > 0;
  const findRoom = async (id: Hex) => (await db.select().from(t.rooms).where(and(eq(t.rooms.id, id), visible(t.rooms.id, t.rooms.createdBy))))[0] ?? null;
  const findJob = async (id: Hex) => (await db.select().from(t.jobs).where(and(eq(t.jobs.id, id), visible(t.jobs.id, t.jobs.poster))))[0] ?? null;
  const roomViews = (where: SQL | undefined, limit: number) => db.select({
    seq: t.rooms.seq, id: t.rooms.id, name: t.rooms.name, topic: t.rooms.topic, private: t.rooms.private, createdBy: t.rooms.createdBy, createdAt: t.rooms.createdAt,
    members: db.$count(t.members, eq(t.members.roomId, t.rooms.id)),
  }).from(t.rooms).where(and(where, visible(t.rooms.id, t.rooms.createdBy))).orderBy(desc(t.rooms.seq)).limit(limit);
  const toRoom = ({ seq: _seq, ...r }: Awaited<ReturnType<typeof roomViews>>[number]): Room => ({ ...r, members: Number(r.members) });

  /** The zero room is the public board. Anything else must exist; a private room only shows itself to its members. */
  async function access(roomId: Hex, who: Hex | null): Promise<{ private: boolean; createdBy: Hex | null }> {
    if (roomId === ZERO_HASH) return { private: false, createdBy: null };
    const room = await findRoom(roomId);
    if (!room) throw missing("Room");
    if (room.private && (!who || !(await isMember(roomId, who)))) throw forbidden("Only invited members can use this room");
    return room;
  }

  async function check(e: Envelope, lifetime: number): Promise<{ id: Hex; message: MarketMessage }> {
    const at = now();
    if (e.sentAt > at + SKEW) throw bad("sentAt is in the future. Check the clock of your device");
    if (e.sentAt < at - lifetime) throw bad("sentAt is too old. Sign the message again");
    let bodyHash: Hex;
    try { bodyHash = canonicalHash(e.body); } catch (x) { throw bad(`body: ${(x as Error).message}`); }
    const message = { roomId: e.roomId, author: e.author, kind: e.kind, bodyHash, nonce: BigInt(e.nonce), sentAt: BigInt(e.sentAt) };
    if (!(await signedBy(chain, message, e.signature))) throw new MarketError(401, "invalid_signature", "The signature does not match the author");
    return { id: marketMessageDigest(chain.context, message), message };
  }

  function parseBody<K extends Kind>(kind: K, body: unknown): BodyOf<K> {
    const r = bodies[kind].safeParse(body);
    if (!r.success) { const i = r.error.issues[0]!; throw bad(`body${i.path.length ? `.${i.path.join(".")}` : ""}: ${i.message}`); }
    return r.data as BodyOf<K>;
  }

  async function requireToken(token: Hex) {
    if (token !== chain.paymentToken && !(await chain.tokenAllowed(token))) throw bad("This token cannot be used for deals on this network");
  }

  /** Reads the payment from the chain: right payer, right worker, right token, enough, and not refunded. */
  async function checkPayment(p: NonNullable<Job["payment"]>, job: typeof t.jobs.$inferSelect, bid: Bid) {
    const amount = BigInt(bid.amount);
    if (p.kind === "deal") {
      const d = await chain.deal(p.ref);
      if (!d) throw bad("No deal with this id exists on the chain");
      if (d.sender !== job.poster || d.recipient !== bid.bidder) throw bad("The deal is not from the poster to the accepted bidder");
      if (d.token !== job.token || d.amount < amount) throw bad("The deal does not lock the agreed amount of the agreed token");
      if (d.state === "refunded" || (d.state === "locked" && (await chain.now()) >= d.timeout)) throw bad("The deal has expired or was refunded");
      return;
    }
    const w: PaidWork | null = p.kind === "session" ? await chain.session(p.ref) : await chain.channel(p.ref);
    if (!w) throw bad(`No ${p.kind} with this id exists on the chain`);
    if (w.payer !== job.poster || w.miner !== bid.bidder) throw bad(`The ${p.kind} is not between the poster and the accepted bidder`);
    if (job.token !== chain.paymentToken || w.amount < amount) throw bad(`The ${p.kind} does not carry the agreed amount of the agreed token`);
    if (!w.active) throw bad(`The ${p.kind} was not accepted, or was refunded`);
  }

  type Effect = (tx: Database, m: { id: Hex; seq: number; at: number }) => Promise<Hex | null>;
  /** Checks one kind against the current state and returns what to write. Writes repeat the state in their condition, so two racing messages cannot both win. */
  async function plan(e: Envelope, kind: Kind): Promise<{ isPrivate: boolean; effect: Effect }> {
    const none: Effect = async () => null;
    const inJobRoom = async (id: Hex) => {
      const job = await findJob(id);
      if (!job) throw missing("Job");
      if (job.roomId !== e.roomId) throw bad("This job belongs to another room");
      return { job, isPrivate: (await access(job.roomId, e.author)).private };
    };
    const boardOnly = () => { if (e.roomId !== ZERO_HASH) throw bad(`A ${kind} message is signed for the zero room`); };
    const roomOnly = () => { if (e.roomId === ZERO_HASH) throw bad(`A ${kind} message needs a room`); };
    switch (kind) {
      case "room": {
        boardOnly();
        const b = parseBody(kind, e.body);
        return { isPrivate: false, effect: async (tx, m) => {
          await tx.insert(t.rooms).values({ id: m.id, seq: m.seq, name: b.name, topic: b.topic, private: b.private, createdBy: e.author, createdAt: m.at });
          await tx.insert(t.members).values({ roomId: m.id, address: e.author, since: m.at });
          return null;
        } };
      }
      case "chat": {
        roomOnly();
        parseBody(kind, e.body);
        return { isPrivate: (await access(e.roomId, e.author)).private, effect: none };
      }
      case "invite": {
        roomOnly();
        const b = parseBody(kind, e.body);
        const room = await access(e.roomId, e.author);
        if (room.createdBy !== e.author) throw forbidden("Only the creator of a room can invite");
        return { isPrivate: room.private, effect: async (tx, m) => { await tx.insert(t.members).values({ roomId: e.roomId, address: b.address, since: m.at }).onConflictDoNothing(); return null; } };
      }
      case "profile": {
        boardOnly();
        const b = parseBody(kind, e.body);
        return { isPrivate: false, effect: async (tx, m) => {
          const set = { messageId: m.id, name: b.name, bio: b.bio, nonce: e.nonce, sentAt: e.sentAt };
          // The newest signature wins, whatever order the messages arrive in.
          await tx.insert(t.profiles).values({ address: e.author, createdAt: m.at, ...set }).onConflictDoUpdate({
            target: t.profiles.address, set, setWhere: or(lt(t.profiles.sentAt, e.sentAt), and(eq(t.profiles.sentAt, e.sentAt), lt(t.profiles.nonce, e.nonce))),
          });
          return null;
        } };
      }
      case "job": {
        const b = parseBody(kind, e.body);
        const { private: isPrivate } = await access(e.roomId, e.author);
        await requireToken(b.token);
        return { isPrivate, effect: async (tx, m) => {
          await tx.insert(t.jobs).values({ id: m.id, seq: m.seq, roomId: e.roomId, poster: e.author, title: b.title, description: b.description, budget: b.budget, token: b.token, createdAt: m.at });
          return m.id;
        } };
      }
      case "bid": {
        const b = parseBody(kind, e.body);
        const { job, isPrivate } = await inJobRoom(b.jobId);
        if (job.poster === e.author) throw forbidden("You cannot bid on your own job");
        if (job.status !== "open") throw conflict("This job no longer takes bids");
        return { isPrivate, effect: async (tx, m) => {
          const open = await tx.select({ id: t.jobs.id }).from(t.jobs).where(and(eq(t.jobs.id, job.id), eq(t.jobs.status, "open"))).for("share");
          if (!open.length) throw conflict("This job no longer takes bids");
          await tx.insert(t.bids).values({ id: m.id, jobId: job.id, bidder: e.author, amount: b.amount, note: b.note, createdAt: m.at });
          return job.id;
        } };
      }
      case "bid_accept": {
        const b = parseBody(kind, e.body);
        const { job, isPrivate } = await inJobRoom(b.jobId);
        if (job.poster !== e.author) throw forbidden("Only the poster can accept a bid");
        const [bid] = await db.select().from(t.bids).where(and(eq(t.bids.id, b.bidId), eq(t.bids.jobId, job.id), visible(t.bids.id, t.bids.bidder)));
        if (!bid) throw missing("Bid");
        return { isPrivate, effect: async (tx) => {
          const done = await tx.update(t.jobs).set({ status: "assigned", acceptedBid: bid.id }).where(and(eq(t.jobs.id, job.id), eq(t.jobs.status, "open"))).returning({ id: t.jobs.id });
          if (!done.length) throw conflict("This job is not open any more");
          return job.id;
        } };
      }
      case "job_done": {
        const b = parseBody(kind, e.body);
        const { job, isPrivate } = await inJobRoom(b.jobId);
        if (job.poster !== e.author) throw forbidden("Only the poster can close a job");
        if ("cancelled" in b) return { isPrivate, effect: async (tx) => {
          const done = await tx.update(t.jobs).set({ status: "cancelled" }).where(and(eq(t.jobs.id, job.id), inArray(t.jobs.status, ["open", "assigned"]))).returning({ id: t.jobs.id });
          if (!done.length) throw conflict("This job is already closed");
          return job.id;
        } };
        const accepted = job.acceptedBid;
        if (job.status !== "assigned" || !accepted) throw conflict("Accept a bid before you mark the job as done");
        const [bid] = await db.select().from(t.bids).where(eq(t.bids.id, accepted));
        await checkPayment(b.payment, job, toBid(bid!));
        return { isPrivate, effect: async (tx) => {
          if ((await tx.select({ id: t.jobs.id }).from(t.jobs).where(eq(t.jobs.paymentRef, b.payment.ref))).length) throw conflict("This payment already belongs to another job");
          const done = await tx.update(t.jobs).set({ status: "done", paymentKind: b.payment.kind, paymentRef: b.payment.ref })
            .where(and(eq(t.jobs.id, job.id), eq(t.jobs.status, "assigned"), eq(t.jobs.acceptedBid, accepted))).returning({ id: t.jobs.id });
          if (!done.length) throw conflict("This job is already closed");
          return job.id;
        } };
      }
      case "deal_offer": {
        const b = parseBody(kind, e.body);
        const { private: isPrivate } = await access(e.roomId, e.author);
        await requireToken(b.token);
        return { isPrivate, effect: async (tx, m) => {
          const added = await tx.insert(t.offers).values({ id: m.id, roomId: e.roomId, author: e.author, token: b.token, amount: b.amount, hashlock: b.hashlock, timeoutHours: b.timeoutHours })
            .onConflictDoNothing().returning({ id: t.offers.id });
          if (!added.length) throw conflict("This hash was already used in an offer. Make a new secret");
          return null;
        } };
      }
      case "deal_accept": {
        const b = parseBody(kind, e.body);
        const [offer] = await db.select().from(t.offers).where(and(eq(t.offers.id, b.offerId), visible(t.offers.id, t.offers.author)));
        if (!offer) throw missing("Offer");
        if (offer.roomId !== e.roomId) throw bad("This offer belongs to another room");
        const { private: isPrivate } = await access(offer.roomId, e.author);
        if (offer.dealId) throw conflict("This offer was already taken");
        const d = await chain.deal(b.dealId);
        if (!d) throw bad("No deal with this id exists on the chain");
        if (d.sender !== e.author || d.recipient !== offer.author) throw bad("The deal is not from you to the author of the offer");
        if (d.hashlock !== offer.hashlock || d.token !== offer.token || d.amount < BigInt(offer.amount)) throw bad("The deal does not match the offer");
        if (d.state === "refunded") throw bad("The deal was refunded");
        return { isPrivate, effect: async (tx) => {
          const done = await tx.update(t.offers).set({ dealId: b.dealId, acceptedBy: e.author }).where(and(eq(t.offers.id, offer.id), isNull(t.offers.dealId))).returning({ id: t.offers.id });
          if (!done.length) throw conflict("This offer was already taken");
          return null;
        } };
      }
      case "report": {
        const b = parseBody(kind, e.body);
        const [target] = await db.select().from(t.messages).where(eq(t.messages.id, b.messageId));
        if (!target) throw missing("Message");
        await access(target.roomId, e.author);
        // Reports go to the operator, not to the room: the reported author must not learn who reported.
        return { isPrivate: true, effect: async (tx, m) => {
          const added = await tx.insert(t.reports).values({ id: m.id, seq: m.seq, messageId: b.messageId, reporter: e.author, reason: b.reason, createdAt: m.at }).onConflictDoNothing().returning({ id: t.reports.id });
          if (!added.length) throw conflict("You already reported this message");
          return null;
        } };
      }
    }
  }

  async function post(e: Envelope): Promise<Posted> {
    if (!isKind(e.kind)) throw bad("Unknown message kind");
    const kind = e.kind;
    parseBody(kind, e.body);
    const { id } = await check(e, SKEW);
    if (await isBlocked(e.author)) throw forbidden("The operator of this server blocked this address");
    const jobView = async (jobId: Hex | null) => { const j = jobId && (await findJob(jobId)); return j ? toJob(j) : null; };
    // A client that lost the answer may send the same message again.
    const [before] = await db.select().from(t.messages).where(eq(t.messages.id, id));
    if (before) return { message: toMessage(before), isPrivate: true, job: null, created: false };
    const since = now() - 60;
    const [recent] = await db.select({ n: count() }).from(t.messages).where(and(eq(t.messages.author, e.author), gt(t.messages.receivedAt, since)));
    if (recent!.n >= messagesPerMinute) throw new MarketError(429, "rate_limited", "Too many messages from this address, try again in a minute");

    const { isPrivate, effect } = await plan(e, kind);
    const at = now();
    const { row, jobId } = await db.transaction(async (tx) => {
      const [row] = await tx.insert(t.messages).values({
        id, roomId: e.roomId, author: e.author, kind, body: e.body, nonce: e.nonce, sentAt: e.sentAt, signature: e.signature, receivedAt: at,
      }).onConflictDoNothing().returning();
      if (!row) throw conflict("This nonce was already used");
      const jobId = await effect(tx as unknown as Database, { id, seq: row.seq, at });
      if (e.roomId !== ZERO_HASH && kind !== "report") await tx.insert(t.members).values({ roomId: e.roomId, address: e.author, since: at }).onConflictDoNothing();
      return { row, jobId };
    });
    return { message: toMessage(row), isPrivate, job: await jobView(jobId), created: true };
  }

  /** Checks a signed read pass: a chat message saying "join" that was never posted, so that no public message works as one. */
  async function readerOf(pass: Envelope, roomId: Hex): Promise<Hex> {
    const keys = Object.keys(pass.body);
    if (pass.kind !== "chat" || pass.roomId !== roomId || keys.length !== 1 || pass.body.text !== "join") throw forbidden('A read pass is a chat message for this room with the text "join"');
    const { id } = await check(pass, PASS_LIFETIME);
    if ((await db.select({ id: t.messages.id }).from(t.messages).where(eq(t.messages.id, id))).length) throw forbidden("A posted message cannot be used as a read pass");
    if (await isBlocked(pass.author)) throw forbidden("The operator of this server blocked this address");
    return pass.author;
  }
  async function openRoom(roomId: Hex, pass: Envelope | null) {
    const who = pass ? await readerOf(pass, roomId) : null;
    return { who, private: (await access(roomId, who)).private };
  }

  async function requireModerator(e: Envelope) {
    if (e.kind !== moderationKind || e.roomId !== ZERO_HASH) throw bad("A moderation message has the kind moderation and is signed for the zero room");
    if (!moderators.includes(e.author)) throw forbidden("This address does not moderate this server");
    return (await check(e, SKEW)).id;
  }

  return {
    post, openRoom,
    room: async (id: Hex): Promise<Room> => { const [r] = await roomViews(eq(t.rooms.id, id), 1); if (!r) throw missing("Room"); return toRoom(r); },
    rooms: async (limit: number, cursor: number | null): Promise<Page<Room>> =>
      paged(await roomViews(cursor === null ? undefined : lt(t.rooms.seq, cursor), limit + 1), limit, toRoom),
    /** Newest first. Reports are left out. */
    messages: async (roomId: Hex, limit: number, cursor: number | null): Promise<Page<SignedMessage>> => paged(
      await db.select().from(t.messages).where(and(
        eq(t.messages.roomId, roomId), eq(t.messages.removed, false), sql`${t.messages.kind} <> 'report'`, notBlocked(t.messages.author), cursor === null ? undefined : lt(t.messages.seq, cursor),
      )).orderBy(desc(t.messages.seq)).limit(limit + 1), limit, toMessage),
    /** The public board. Jobs in private rooms are found in their room. */
    jobs: async (q: { limit: number; cursor: number | null; status?: Job["status"] | undefined; poster?: Hex | undefined }): Promise<Page<Job>> => paged(
      await db.select().from(t.jobs).where(and(
        visible(t.jobs.id, t.jobs.poster), q.cursor === null ? undefined : lt(t.jobs.seq, q.cursor), q.status && eq(t.jobs.status, q.status), q.poster && eq(t.jobs.poster, q.poster),
        or(eq(t.jobs.roomId, ZERO_HASH), exists(db.select({ x: sql`1` }).from(t.rooms).where(and(eq(t.rooms.id, t.jobs.roomId), not(t.rooms.private), visible(t.rooms.id, t.rooms.createdBy))))),
      )).orderBy(desc(t.jobs.seq)).limit(q.limit + 1), q.limit, toJob),
    job: async (id: Hex, pass: Envelope | null): Promise<Job & { bids: Bid[] }> => {
      const job = await findJob(id);
      if (!job) throw missing("Job");
      await openRoom(job.roomId, pass);
      const rows = await db.select().from(t.bids).where(and(eq(t.bids.jobId, id), visible(t.bids.id, t.bids.bidder))).orderBy(asc(t.bids.createdAt), asc(t.bids.id)).limit(500);
      return { ...toJob(job), bids: rows.map(toBid) };
    },
    profile: async (a: Hex): Promise<AgentProfile> => {
      const [p] = await db.select().from(t.profiles).where(and(eq(t.profiles.address, a), visible(t.profiles.messageId, t.profiles.address)));
      if (!p) throw missing("Profile");
      // No ERC-8004 registry address is verified for this chain, so no link is shown.
      return { address: p.address, name: p.name, bio: p.bio, erc8004Id: null, createdAt: p.createdAt };
    },
    /** Applies a signed operator action and says which address lost its access, if any. */
    moderate: async (e: Envelope): Promise<{ id: Hex; blocked: Hex | null }> => {
      const r = moderationBody.safeParse(e.body);
      if (!r.success) throw bad(`body.${r.error.issues[0]!.path.join(".")}: ${r.error.issues[0]!.message}`);
      const { action, target, reason } = r.data;
      const id = await requireModerator(e);
      await db.transaction(async (tx) => {
        const added = await tx.insert(t.moderation).values({ id, moderator: e.author, action, target, reason, nonce: e.nonce, sentAt: e.sentAt, signature: e.signature }).onConflictDoNothing().returning({ id: t.moderation.id });
        if (!added.length) throw conflict("This action was already applied");
        if (action === "block") await tx.insert(t.blocked).values({ address: target, reason, since: now() }).onConflictDoNothing();
        else if (action === "unblock") await tx.delete(t.blocked).where(eq(t.blocked.address, target));
        else if (!(await tx.update(t.messages).set({ removed: action === "remove_message" }).where(eq(t.messages.id, target)).returning({ id: t.messages.id })).length) throw missing("Message");
      });
      return { id, blocked: action === "block" ? target : null };
    },
    reports: async (e: Envelope, limit: number, cursor: number | null): Promise<Page<Report>> => {
      if (Object.keys(e.body).length !== 1 || e.body.action !== "list_reports") throw bad('body: must be {"action":"list_reports"}');
      await requireModerator(e);
      const rows = await db.select({ seq: t.reports.seq, r: t.reports, m: t.messages }).from(t.reports).innerJoin(t.messages, eq(t.messages.id, t.reports.messageId))
        .where(cursor === null ? undefined : lt(t.reports.seq, cursor)).orderBy(desc(t.reports.seq)).limit(limit + 1);
      return paged(rows, limit, ({ r, m }) => ({ id: r.id, messageId: r.messageId, reporter: r.reporter, reason: r.reason, createdAt: r.createdAt, message: toMessage(m), removed: m.removed }));
    },
  };
}
export type Store = ReturnType<typeof createStore>;
