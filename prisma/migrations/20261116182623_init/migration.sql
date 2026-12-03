-- CreateEnum
CREATE TYPE "mode" AS ENUM ('Test', 'Live');

-- CreateEnum
CREATE TYPE "api_key_kind" AS ENUM ('Secret', 'Public');

-- CreateEnum
CREATE TYPE "payment_status" AS ENUM ('Pending', 'Processing', 'Succeeded', 'Failed', 'Abandoned', 'Expired');

-- CreateEnum
CREATE TYPE "refund_status" AS ENUM ('Pending', 'Processed', 'Failed');

-- CreateEnum
CREATE TYPE "transfer_status" AS ENUM ('Pending', 'Processing', 'Succeeded', 'Failed');

-- CreateEnum
CREATE TYPE "virtual_account_status" AS ENUM ('Active', 'Deactivated');

-- CreateEnum
CREATE TYPE "delivery_status" AS ENUM ('Pending', 'Succeeded', 'Failed');

-- CreateEnum
CREATE TYPE "ledger_account_type" AS ENUM ('MerchantPending', 'MerchantAvailable', 'ProcessorClearing', 'PlatformFees', 'RefundsInTransit', 'PayoutsInTransit');

-- CreateEnum
CREATE TYPE "ledger_entry_kind" AS ENUM ('Charge', 'Settlement', 'Refund', 'RefundCompleted', 'RefundReversed', 'VirtualAccountCredit', 'Payout', 'PayoutCompleted', 'PayoutReversed');

-- CreateTable
CREATE TABLE "merchants" (
    "id" UUID NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "live_enabled" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "merchants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "kind" "api_key_kind" NOT NULL,
    "key_hash" CHAR(64) NOT NULL,
    "last4" VARCHAR(4) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "amount" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "reference" VARCHAR(100) NOT NULL,
    "description" VARCHAR(500),
    "customer_email" VARCHAR(320) NOT NULL,
    "callback_url" VARCHAR(2048),
    "metadata" JSONB,
    "status" "payment_status" NOT NULL,
    "checkout_token" VARCHAR(43) NOT NULL,
    "channel" VARCHAR(32),
    "card_brand" VARCHAR(32),
    "card_last4" CHAR(4),
    "processor_reference" VARCHAR(100),
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "paid_at" TIMESTAMPTZ(6),
    "fee" BIGINT,
    "amount_refunded" BIGINT NOT NULL,
    "settlement_id" UUID,
    "failure_code" VARCHAR(64),
    "failure_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "payment_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "reason" VARCHAR(500),
    "status" "refund_status" NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "from_pending" BIGINT NOT NULL,
    "from_available" BIGINT NOT NULL,
    "processor_reference" VARCHAR(100),
    "failure_reason" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_accounts" (
    "id" UUID NOT NULL,
    "merchant_id" UUID,
    "mode" "mode" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "type" "ledger_account_type" NOT NULL,
    "balance" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ledger_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_entries" (
    "id" UUID NOT NULL,
    "kind" "ledger_entry_kind" NOT NULL,
    "source_id" UUID NOT NULL,
    "merchant_id" UUID,
    "mode" "mode" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ledger_lines" (
    "id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,
    "balance_after" BIGINT,

    CONSTRAINT "ledger_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlements" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amount" BIGINT NOT NULL,
    "payment_count" INTEGER NOT NULL,
    "credit_count" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "settlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transfer_recipients" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "bank_code" VARCHAR(16) NOT NULL,
    "bank_name" VARCHAR(200) NOT NULL,
    "account_number" CHAR(10) NOT NULL,
    "account_name" VARCHAR(200) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "transfer_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transfers" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "recipient_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,
    "fee" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "reference" VARCHAR(100) NOT NULL,
    "reason" VARCHAR(200),
    "status" "transfer_status" NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "processor_reference" VARCHAR(100),
    "failure_reason" VARCHAR(200),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "virtual_accounts" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "account_reference" VARCHAR(100) NOT NULL,
    "customer_name" VARCHAR(100) NOT NULL,
    "customer_email" VARCHAR(320),
    "account_name" VARCHAR(100) NOT NULL,
    "account_number" CHAR(10) NOT NULL,
    "bank_code" CHAR(3) NOT NULL,
    "bank_name" VARCHAR(100) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "metadata" JSONB,
    "status" "virtual_account_status" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "virtual_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "virtual_account_credits" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "virtual_account_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,
    "fee" BIGINT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "session_id" VARCHAR(64) NOT NULL,
    "sender_name" VARCHAR(100),
    "sender_account_number" VARCHAR(10),
    "sender_bank_name" VARCHAR(100),
    "narration" VARCHAR(200),
    "received_at" TIMESTAMPTZ(6) NOT NULL,
    "settlement_id" UUID,

    CONSTRAINT "virtual_account_credits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_endpoints" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "secret" VARCHAR(64) NOT NULL,
    "previous_secret" VARCHAR(64),
    "previous_secret_expires_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhook_endpoints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "payload" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "endpoint_id" UUID NOT NULL,
    "status" "delivery_status" NOT NULL,
    "attempt_count" INTEGER NOT NULL,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL,
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMPTZ(6),
    "last_status_code" INTEGER,
    "last_error" VARCHAR(500),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_attempts" (
    "id" UUID NOT NULL,
    "delivery_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "status_code" INTEGER,
    "error" VARCHAR(500),
    "response_body" VARCHAR(1024),

    CONSTRAINT "webhook_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "merchant_id" UUID,
    "mode" "mode",
    "actor_type" VARCHAR(16) NOT NULL,
    "actor_id" UUID,
    "method" VARCHAR(8) NOT NULL,
    "route" VARCHAR(200) NOT NULL,
    "status_code" INTEGER NOT NULL,
    "request_body" VARCHAR(8000),
    "idempotency_key" VARCHAR(255),
    "ip_address" VARCHAR(64),
    "correlation_id" VARCHAR(64) NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_hash_key" ON "api_keys"("key_hash");

-- CreateIndex
CREATE INDEX "api_keys_merchant_id_mode_kind_idx" ON "api_keys"("merchant_id", "mode", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "payments_checkout_token_key" ON "payments"("checkout_token");

-- CreateIndex
CREATE INDEX "payments_status_expires_at_idx" ON "payments"("status", "expires_at");

-- CreateIndex
CREATE INDEX "payments_merchant_id_mode_created_at_idx" ON "payments"("merchant_id", "mode", "created_at");

-- CreateIndex
-- Hand-written: finds succeeded payments still waiting for settlement.
CREATE INDEX "ix_payments_unsettled" ON "payments"("merchant_id", "mode", "currency", "paid_at") WHERE status = 'Succeeded' AND settlement_id IS NULL;

-- CreateIndex
CREATE INDEX "payments_settlement_id_idx" ON "payments"("settlement_id");

-- CreateIndex
CREATE UNIQUE INDEX "ux_payments_merchant_mode_idempotency_key" ON "payments"("merchant_id", "mode", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "ux_payments_merchant_mode_reference" ON "payments"("merchant_id", "mode", "reference");

-- CreateIndex
CREATE INDEX "refunds_payment_id_idx" ON "refunds"("payment_id");

-- CreateIndex
-- Hand-written: refunds still waiting for the processor.
CREATE INDEX "ix_refunds_pending" ON "refunds"("created_at") WHERE status = 'Pending';

-- CreateIndex
CREATE UNIQUE INDEX "ux_refunds_merchant_mode_idempotency_key" ON "refunds"("merchant_id", "mode", "idempotency_key");

-- CreateIndex
-- Hand-written: NULLS NOT DISTINCT, so there is exactly one platform account per mode/currency/type.
CREATE UNIQUE INDEX "ux_ledger_accounts_key" ON "ledger_accounts"("merchant_id", "mode", "currency", "type") NULLS NOT DISTINCT;

-- CreateIndex
CREATE INDEX "ledger_entries_merchant_id_created_at_idx" ON "ledger_entries"("merchant_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ux_ledger_entries_kind_source" ON "ledger_entries"("kind", "source_id");

-- CreateIndex
CREATE INDEX "ledger_lines_account_id_idx" ON "ledger_lines"("account_id");

-- CreateIndex
CREATE INDEX "ledger_lines_entry_id_idx" ON "ledger_lines"("entry_id");

-- CreateIndex
CREATE INDEX "settlements_merchant_id_mode_created_at_idx" ON "settlements"("merchant_id", "mode", "created_at");

-- CreateIndex
CREATE INDEX "transfer_recipients_merchant_id_mode_idx" ON "transfer_recipients"("merchant_id", "mode");

-- CreateIndex
CREATE INDEX "transfers_status_created_at_idx" ON "transfers"("status", "created_at");

-- CreateIndex
CREATE INDEX "transfers_recipient_id_idx" ON "transfers"("recipient_id");

-- CreateIndex
CREATE UNIQUE INDEX "ux_transfers_merchant_mode_idempotency_key" ON "transfers"("merchant_id", "mode", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "ux_transfers_merchant_mode_reference" ON "transfers"("merchant_id", "mode", "reference");

-- CreateIndex
CREATE UNIQUE INDEX "ux_virtual_accounts_account_number" ON "virtual_accounts"("account_number");

-- CreateIndex
CREATE INDEX "virtual_accounts_merchant_id_mode_created_at_idx" ON "virtual_accounts"("merchant_id", "mode", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ux_virtual_accounts_merchant_mode_reference" ON "virtual_accounts"("merchant_id", "mode", "account_reference");

-- CreateIndex
CREATE INDEX "virtual_account_credits_virtual_account_id_received_at_idx" ON "virtual_account_credits"("virtual_account_id", "received_at");

-- CreateIndex
-- Hand-written: credits still waiting for settlement.
CREATE INDEX "ix_virtual_account_credits_unsettled" ON "virtual_account_credits"("merchant_id", "mode", "currency", "received_at") WHERE settlement_id IS NULL;

-- CreateIndex
CREATE INDEX "virtual_account_credits_settlement_id_idx" ON "virtual_account_credits"("settlement_id");

-- CreateIndex
CREATE UNIQUE INDEX "ux_virtual_account_credits_mode_session" ON "virtual_account_credits"("mode", "session_id");

-- CreateIndex
CREATE UNIQUE INDEX "ux_webhook_endpoints_merchant_mode" ON "webhook_endpoints"("merchant_id", "mode");

-- CreateIndex
CREATE INDEX "webhook_events_merchant_id_mode_created_at_idx" ON "webhook_events"("merchant_id", "mode", "created_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_event_id_idx" ON "webhook_deliveries"("event_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_endpoint_id_idx" ON "webhook_deliveries"("endpoint_id");

-- CreateIndex
-- Hand-written: the delivery queue.
CREATE INDEX "ix_webhook_deliveries_due" ON "webhook_deliveries"("next_attempt_at") WHERE status = 'Pending';

-- CreateIndex
CREATE INDEX "webhook_attempts_delivery_id_idx" ON "webhook_attempts"("delivery_id");

-- CreateIndex
CREATE INDEX "audit_logs_merchant_id_mode_created_at_idx" ON "audit_logs"("merchant_id", "mode", "created_at");

-- CreateIndex
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs"("created_at");

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ledger_lines_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfer_recipients" ADD CONSTRAINT "transfer_recipients_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_recipient_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "transfer_recipients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "virtual_accounts" ADD CONSTRAINT "virtual_accounts_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "virtual_account_credits" ADD CONSTRAINT "virtual_account_credits_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "virtual_account_credits" ADD CONSTRAINT "virtual_account_credits_virtual_account_id_fkey" FOREIGN KEY ("virtual_account_id") REFERENCES "virtual_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "virtual_account_credits" ADD CONSTRAINT "virtual_account_credits_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "webhook_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_attempts" ADD CONSTRAINT "webhook_attempts_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "webhook_deliveries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------
-- Hand-written CHECK constraints. Prisma cannot model these; they back up the domain's own
-- checks so that no code path (or manual SQL) can break the money invariants.
-- ---------------------------------------------------------------------------------------

-- No code path may leave a merchant owing money it never had.
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ck_ledger_accounts_merchant_balance_non_negative"
  CHECK (type NOT IN ('MerchantPending', 'MerchantAvailable') OR balance >= 0);
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ck_ledger_accounts_merchant_iff_merchant_type"
  CHECK ((merchant_id IS NULL) = (type NOT IN ('MerchantPending', 'MerchantAvailable')));
ALTER TABLE "ledger_lines" ADD CONSTRAINT "ck_ledger_lines_amount_non_zero" CHECK (amount <> 0);

ALTER TABLE "payments" ADD CONSTRAINT "ck_payments_amount_positive" CHECK (amount > 0);
ALTER TABLE "payments" ADD CONSTRAINT "ck_payments_currency_format" CHECK (currency ~ '^[A-Z]{3}$');
ALTER TABLE "payments" ADD CONSTRAINT "ck_payments_fee_within_amount" CHECK (fee IS NULL OR (fee >= 0 AND fee <= amount));
ALTER TABLE "payments" ADD CONSTRAINT "ck_payments_refunds_within_amount" CHECK (amount_refunded >= 0 AND amount_refunded <= amount);

ALTER TABLE "refunds" ADD CONSTRAINT "ck_refunds_amount_positive" CHECK (amount > 0);
ALTER TABLE "refunds" ADD CONSTRAINT "ck_refunds_funding"
  CHECK (from_pending >= 0 AND from_available >= 0 AND from_pending + from_available = amount);

ALTER TABLE "transfers" ADD CONSTRAINT "ck_transfers_amount_positive" CHECK (amount > 0);
ALTER TABLE "transfers" ADD CONSTRAINT "ck_transfers_fee_non_negative" CHECK (fee >= 0);

ALTER TABLE "virtual_account_credits" ADD CONSTRAINT "ck_virtual_account_credits_amount_positive" CHECK (amount > 0);
ALTER TABLE "virtual_account_credits" ADD CONSTRAINT "ck_virtual_account_credits_fee_within_amount" CHECK (fee >= 0 AND fee <= amount);
