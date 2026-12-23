CREATE TABLE "evidence_attestations" (
	"work_id" text NOT NULL,
	"verifier" text NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "evidence_attestations_work_id_verifier_pk" PRIMARY KEY("work_id","verifier")
);
--> statement-breakpoint
CREATE TABLE "audits" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"work_id" text NOT NULL,
	"turn_index" bigint NOT NULL,
	"pass" boolean NOT NULL,
	"evidence_hash" text NOT NULL,
	"reason" text NOT NULL,
	"operator_adjudicated" boolean NOT NULL,
	"at" bigint NOT NULL,
	"tx_hash" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "blocks" (
	"number" bigint PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"timestamp" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"epoch" bigint NOT NULL,
	"account" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "claims_epoch_account_pk" PRIMARY KEY("epoch","account")
);
--> statement-breakpoint
CREATE TABLE "deals" (
	"id" text PRIMARY KEY NOT NULL,
	"sender" text NOT NULL,
	"recipient" text NOT NULL,
	"token" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"hashlock" text NOT NULL,
	"timeout" bigint NOT NULL,
	"state" text NOT NULL,
	"preimage" text,
	"created_at" bigint NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delegate_spends" (
	"work_id" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"delegate" text NOT NULL,
	"amount" numeric(78,0) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "disputes" (
	"id" text PRIMARY KEY NOT NULL,
	"work_id" text NOT NULL,
	"challenger" text NOT NULL,
	"miner" text NOT NULL,
	"turn_index" bigint NOT NULL,
	"claim" integer NOT NULL,
	"status" text NOT NULL,
	"verdict" text DEFAULT 'None' NOT NULL,
	"bond" numeric(78,0) NOT NULL,
	"opened_at" bigint NOT NULL,
	"deadline" bigint NOT NULL,
	"verdict_at" bigint,
	"executable_at" bigint,
	"evidence_hash" text,
	"reason" text,
	"operator_adjudicated" boolean,
	"lo" bigint NOT NULL,
	"hi" bigint NOT NULL,
	"slashed" numeric(78,0),
	"refunded" numeric(78,0),
	"bounty" numeric(78,0),
	"resolved_at" bigint,
	"overturned" jsonb,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "epoch_documents" (
	"epoch" bigint NOT NULL,
	"root" text NOT NULL,
	"document" jsonb NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "epoch_documents_epoch_root_pk" PRIMARY KEY("epoch","root")
);
--> statement-breakpoint
CREATE TABLE "epochs" (
	"epoch" bigint PRIMARY KEY NOT NULL,
	"root" text NOT NULL,
	"total" numeric(78,0) NOT NULL,
	"uri" text NOT NULL,
	"posted_at" bigint NOT NULL,
	"claimable_at" bigint NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"cancel_reason" text,
	"claimed_total" numeric(78,0) DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"block_number" bigint NOT NULL,
	"log_index" integer NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"at" bigint NOT NULL,
	"contract" text NOT NULL,
	"address" text NOT NULL,
	"name" text NOT NULL,
	"args" jsonb NOT NULL,
	"work_id" text,
	"dispute_id" text
);
--> statement-breakpoint
CREATE TABLE "evidence" (
	"work_id" text PRIMARY KEY NOT NULL,
	"hash" text,
	"miner" text,
	"requested_deadline" bigint,
	"unavailable" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gas_funders" (
	"account" text PRIMARY KEY NOT NULL,
	"funder" text,
	"checked_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "unit_holdings" (
	"id" numeric(78,0) NOT NULL,
	"account" text NOT NULL,
	"units" numeric(78,0) NOT NULL,
	CONSTRAINT "unit_holdings_id_account_pk" PRIMARY KEY("id","account")
);
--> statement-breakpoint
CREATE TABLE "miners" (
	"address" text PRIMARY KEY NOT NULL,
	"endpoint" text NOT NULL,
	"tier" integer NOT NULL,
	"state" text NOT NULL,
	"frozen" boolean DEFAULT false NOT NULL,
	"suspended" boolean DEFAULT false NOT NULL,
	"left_network" boolean DEFAULT false NOT NULL,
	"stake" numeric(78,0) NOT NULL,
	"capacity_gn" numeric(78,0) NOT NULL,
	"load" numeric(78,0) DEFAULT '0' NOT NULL,
	"last_seen" bigint,
	"registered_at" bigint NOT NULL,
	"withdrawable_at" bigint,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "models" (
	"miner" text NOT NULL,
	"model_hash" text NOT NULL,
	"model_id" text NOT NULL,
	"price_in_per_m" numeric(78,0) NOT NULL,
	"price_out_per_m" numeric(78,0) NOT NULL,
	"active" boolean NOT NULL,
	"seq" bigint NOT NULL,
	CONSTRAINT "models_miner_model_hash_pk" PRIMARY KEY("miner","model_hash")
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"work_id" text PRIMARY KEY NOT NULL,
	"miner" text NOT NULL,
	"agent" text NOT NULL,
	"gross" numeric(78,0) NOT NULL,
	"miner_share" numeric(78,0) NOT NULL,
	"audit_share" numeric(78,0) NOT NULL,
	"network_share" numeric(78,0) NOT NULL,
	"releasable_at" bigint NOT NULL,
	"frozen" boolean DEFAULT false NOT NULL,
	"withdrawn" boolean DEFAULT false NOT NULL,
	"refunded" numeric(78,0),
	"cleared_early" boolean DEFAULT false NOT NULL,
	"exposure_released" boolean DEFAULT false NOT NULL,
	"split_at" bigint NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "miner_probes" (
	"address" text PRIMARY KEY NOT NULL,
	"endpoint" text NOT NULL,
	"demo" boolean DEFAULT false NOT NULL,
	"demo_label" text,
	"models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_seen" bigint,
	"checked_at" bigint NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "proofs" (
	"work_id" text PRIMARY KEY NOT NULL,
	"miner" text NOT NULL,
	"agent" text NOT NULL,
	"transcript_root" text NOT NULL,
	"fingerprint_commitment" text NOT NULL,
	"evidence_hash" text NOT NULL,
	"turns" bigint NOT NULL,
	"input_tokens" numeric(78,0) NOT NULL,
	"output_tokens" numeric(78,0) NOT NULL,
	"flops_used" numeric(78,0) NOT NULL,
	"submitted_at" bigint NOT NULL,
	"challenge_deadline" bigint NOT NULL,
	"co_signed" boolean NOT NULL,
	"is_channel" boolean NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "redemptions" (
	"redemption_id" text PRIMARY KEY NOT NULL,
	"id" numeric(78,0) NOT NULL,
	"holder" text NOT NULL,
	"units" numeric(78,0) NOT NULL,
	"request_commitment" text NOT NULL,
	"deliver_by" bigint NOT NULL,
	"state" text NOT NULL,
	"work_id" text,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reward_releases" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"to_stakers" numeric(78,0) NOT NULL,
	"to_epochs" numeric(78,0) NOT NULL,
	"era" integer NOT NULL,
	"at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slashes" (
	"seq" bigint PRIMARY KEY NOT NULL,
	"miner" text NOT NULL,
	"work_id" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"liveness" boolean NOT NULL,
	"at" bigint NOT NULL,
	"tx_hash" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stakes" (
	"account" text PRIMARY KEY NOT NULL,
	"staked" numeric(78,0) DEFAULT '0' NOT NULL,
	"pending" numeric(78,0) DEFAULT '0' NOT NULL,
	"withdrawable_at" bigint,
	"claimed" numeric(78,0) DEFAULT '0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_state" (
	"id" integer PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"deployment_key" text NOT NULL,
	"start_block" bigint NOT NULL,
	"indexed_block" bigint NOT NULL,
	"indexed_at" bigint NOT NULL,
	"confirmed_block" bigint NOT NULL,
	"confirmed_at" bigint NOT NULL,
	"projection_version" integer NOT NULL,
	"reorgs" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "token_funders" (
	"account" text PRIMARY KEY NOT NULL,
	"funder" text NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "units" (
	"id" numeric(78,0) PRIMARY KEY NOT NULL,
	"miner" text NOT NULL,
	"model_hash" text NOT NULL,
	"flops_per_hour" numeric(78,0) NOT NULL,
	"start" bigint NOT NULL,
	"end" bigint NOT NULL,
	"price_per_unit" numeric(78,0) NOT NULL,
	"bond_per_unit" numeric(78,0) NOT NULL,
	"units_total" numeric(78,0) NOT NULL,
	"units_sold" numeric(78,0) DEFAULT '0' NOT NULL,
	"cancelled_units" numeric(78,0) DEFAULT '0' NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verifiers" (
	"address" text PRIMARY KEY NOT NULL,
	"signing_key" text NOT NULL,
	"stake" numeric(78,0) NOT NULL,
	"approved" boolean DEFAULT false NOT NULL,
	"registered" boolean DEFAULT false NOT NULL,
	"unstaking" boolean DEFAULT false NOT NULL,
	"registered_at" bigint NOT NULL,
	"fees_claimed" numeric(78,0) DEFAULT '0' NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "works" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"agent" text NOT NULL,
	"signer" text NOT NULL,
	"miner" text,
	"preferred_miner" text,
	"model_hash" text NOT NULL,
	"status" text NOT NULL,
	"amount" numeric(78,0) NOT NULL,
	"deposit" numeric(78,0),
	"flops" numeric(78,0) DEFAULT '0' NOT NULL,
	"max_latency_ms" bigint,
	"confidential" boolean DEFAULT false NOT NULL,
	"request_commitment" text,
	"accept_deadline" bigint,
	"accepted_at" bigint,
	"submitted_at" bigint,
	"expiry" bigint,
	"challenge_ends_at" bigint,
	"settled_at" bigint,
	"refunded" numeric(78,0),
	"miner_fault" boolean DEFAULT false NOT NULL,
	"created_at" bigint NOT NULL,
	"seq" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "audits_work" ON "audits" USING btree ("work_id");--> statement-breakpoint
CREATE INDEX "deals_seq" ON "deals" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "deals_sender" ON "deals" USING btree ("sender");--> statement-breakpoint
CREATE INDEX "deals_recipient" ON "deals" USING btree ("recipient");--> statement-breakpoint
CREATE INDEX "disputes_work" ON "disputes" USING btree ("work_id");--> statement-breakpoint
CREATE INDEX "disputes_miner" ON "disputes" USING btree ("miner");--> statement-breakpoint
CREATE INDEX "disputes_status" ON "disputes" USING btree ("status");--> statement-breakpoint
CREATE INDEX "events_work" ON "events" USING btree ("work_id","seq");--> statement-breakpoint
CREATE INDEX "events_dispute" ON "events" USING btree ("dispute_id","seq");--> statement-breakpoint
CREATE INDEX "events_name" ON "events" USING btree ("contract","name","seq");--> statement-breakpoint
CREATE INDEX "events_tx" ON "events" USING btree ("tx_hash");--> statement-breakpoint
CREATE INDEX "holdings_account" ON "unit_holdings" USING btree ("account");--> statement-breakpoint
CREATE INDEX "miners_seq" ON "miners" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "models_hash" ON "models" USING btree ("model_hash");--> statement-breakpoint
CREATE INDEX "payments_miner" ON "payments" USING btree ("miner");--> statement-breakpoint
CREATE INDEX "payments_agent" ON "payments" USING btree ("agent");--> statement-breakpoint
CREATE INDEX "proofs_miner" ON "proofs" USING btree ("miner");--> statement-breakpoint
CREATE INDEX "proofs_deadline" ON "proofs" USING btree ("challenge_deadline");--> statement-breakpoint
CREATE INDEX "redemptions_holder" ON "redemptions" USING btree ("holder");--> statement-breakpoint
CREATE INDEX "slashes_miner" ON "slashes" USING btree ("miner");--> statement-breakpoint
CREATE INDEX "works_seq" ON "works" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "works_agent" ON "works" USING btree ("agent","seq");--> statement-breakpoint
CREATE INDEX "works_signer" ON "works" USING btree ("signer");--> statement-breakpoint
CREATE INDEX "works_miner" ON "works" USING btree ("miner","seq");--> statement-breakpoint
CREATE INDEX "works_status" ON "works" USING btree ("status","seq");--> statement-breakpoint
CREATE VIEW "public"."channels" AS (select "id", "kind", "agent", "signer", "miner", "preferred_miner", "model_hash", "status", "amount", "deposit", "flops", "max_latency_ms", "confidential", "request_commitment", "accept_deadline", "accepted_at", "submitted_at", "expiry", "challenge_ends_at", "settled_at", "refunded", "miner_fault", "created_at", "seq" from "works" where "works"."kind" = 'channel');--> statement-breakpoint
CREATE VIEW "public"."sessions" AS (select "id", "kind", "agent", "signer", "miner", "preferred_miner", "model_hash", "status", "amount", "deposit", "flops", "max_latency_ms", "confidential", "request_commitment", "accept_deadline", "accepted_at", "submitted_at", "expiry", "challenge_ends_at", "settled_at", "refunded", "miner_fault", "created_at", "seq" from "works" where "works"."kind" = 'session');