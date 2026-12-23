CREATE TABLE "market_bids" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"bidder" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"note" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_blocked" (
	"address" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"since" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	"room_id" text NOT NULL,
	"poster" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"budget" numeric(78, 0) NOT NULL,
	"token" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"accepted_bid" text,
	"payment_kind" text,
	"payment_ref" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_members" (
	"room_id" text NOT NULL,
	"address" text NOT NULL,
	"since" bigint NOT NULL,
	CONSTRAINT "market_members_room_id_address_pk" PRIMARY KEY("room_id","address")
);
--> statement-breakpoint
CREATE TABLE "market_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"room_id" text NOT NULL,
	"author" text NOT NULL,
	"kind" text NOT NULL,
	"body" jsonb NOT NULL,
	"nonce" numeric(78, 0) NOT NULL,
	"sent_at" bigint NOT NULL,
	"signature" text NOT NULL,
	"received_at" bigint NOT NULL,
	"removed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_moderation" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"moderator" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"reason" text NOT NULL,
	"nonce" numeric(78, 0) NOT NULL,
	"sent_at" bigint NOT NULL,
	"signature" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_offers" (
	"id" text PRIMARY KEY NOT NULL,
	"room_id" text NOT NULL,
	"author" text NOT NULL,
	"token" text NOT NULL,
	"amount" numeric(78, 0) NOT NULL,
	"hashlock" text NOT NULL,
	"timeout_hours" integer NOT NULL,
	"deal_id" text,
	"accepted_by" text
);
--> statement-breakpoint
CREATE TABLE "market_profiles" (
	"address" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"name" text NOT NULL,
	"bio" text NOT NULL,
	"nonce" numeric(78, 0) NOT NULL,
	"sent_at" bigint NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	"message_id" text NOT NULL,
	"reporter" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "market_rooms" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint NOT NULL,
	"name" text NOT NULL,
	"topic" text NOT NULL,
	"private" boolean NOT NULL,
	"created_by" text NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "market_bids_job" ON "market_bids" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "market_jobs_seq" ON "market_jobs" USING btree ("seq");--> statement-breakpoint
CREATE UNIQUE INDEX "market_jobs_payment" ON "market_jobs" USING btree ("payment_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "market_messages_author_nonce" ON "market_messages" USING btree ("author","nonce");--> statement-breakpoint
CREATE INDEX "market_messages_room" ON "market_messages" USING btree ("room_id","seq");--> statement-breakpoint
CREATE INDEX "market_messages_recent" ON "market_messages" USING btree ("author","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "market_moderation_nonce" ON "market_moderation" USING btree ("moderator","nonce");--> statement-breakpoint
CREATE UNIQUE INDEX "market_offers_hashlock" ON "market_offers" USING btree ("hashlock");--> statement-breakpoint
CREATE UNIQUE INDEX "market_offers_deal" ON "market_offers" USING btree ("deal_id");--> statement-breakpoint
CREATE INDEX "market_reports_seq" ON "market_reports" USING btree ("seq");--> statement-breakpoint
CREATE UNIQUE INDEX "market_reports_once" ON "market_reports" USING btree ("message_id","reporter");--> statement-breakpoint
CREATE INDEX "market_rooms_seq" ON "market_rooms" USING btree ("seq");