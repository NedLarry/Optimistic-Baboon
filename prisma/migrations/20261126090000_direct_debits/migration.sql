-- Direct debit: mandates (a customer's authority to debit their bank account) and the debits
-- taken under them. Partial indexes and CHECK constraints are hand-written; keep them when
-- generating later migrations (see README, "Hand-written SQL in migrations").

-- CreateEnum
CREATE TYPE "mandate_status" AS ENUM ('Pending', 'Active', 'Rejected', 'Expired', 'Cancelled');

-- CreateEnum
CREATE TYPE "direct_debit_status" AS ENUM ('Pending', 'Processing', 'Succeeded', 'Failed');

-- AlterEnum
ALTER TYPE "ledger_entry_kind" ADD VALUE 'DirectDebit';

-- AlterTable
ALTER TABLE "settlements" ADD COLUMN     "debit_count" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "mandates" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "reference" VARCHAR(100) NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "customer_email" VARCHAR(320) NOT NULL,
    "account_name" VARCHAR(200) NOT NULL,
    "bank_code" VARCHAR(16) NOT NULL,
    "bank_name" VARCHAR(200) NOT NULL,
    "account_number" CHAR(10) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "max_amount" BIGINT NOT NULL,
    "starts_at" TIMESTAMPTZ(6) NOT NULL,
    "ends_at" TIMESTAMPTZ(6),
    "description" VARCHAR(200),
    "metadata" JSONB,
    "status" "mandate_status" NOT NULL,
    "status_reason" VARCHAR(200),
    "authorization_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "authorized_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" VARCHAR(16),
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "mandates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "direct_debits" (
    "id" UUID NOT NULL,
    "merchant_id" UUID NOT NULL,
    "mode" "mode" NOT NULL,
    "mandate_id" UUID NOT NULL,
    "amount" BIGINT NOT NULL,
    "fee" BIGINT,
    "currency" CHAR(3) NOT NULL,
    "reference" VARCHAR(100) NOT NULL,
    "narration" VARCHAR(100),
    "status" "direct_debit_status" NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "processor_reference" VARCHAR(100),
    "failure_code" VARCHAR(64),
    "failure_message" VARCHAR(500),
    "settlement_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "direct_debits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ux_mandates_code" ON "mandates"("code");

-- CreateIndex
CREATE INDEX "mandates_merchant_id_mode_created_at_idx" ON "mandates"("merchant_id", "mode", "created_at");

-- CreateIndex
-- Hand-written: mandates still waiting for the customer, for the expiry sweep.
CREATE INDEX "ix_mandates_awaiting_authorization" ON "mandates"("authorization_expires_at") WHERE status = 'Pending';

-- CreateIndex
CREATE UNIQUE INDEX "ux_mandates_merchant_mode_idempotency_key" ON "mandates"("merchant_id", "mode", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "ux_mandates_merchant_mode_reference" ON "mandates"("merchant_id", "mode", "reference");

-- CreateIndex
CREATE INDEX "direct_debits_merchant_id_mode_created_at_idx" ON "direct_debits"("merchant_id", "mode", "created_at");

-- CreateIndex
CREATE INDEX "direct_debits_mandate_id_created_at_idx" ON "direct_debits"("mandate_id", "created_at");

-- CreateIndex
CREATE INDEX "direct_debits_status_updated_at_idx" ON "direct_debits"("status", "updated_at");

-- CreateIndex
-- Hand-written: the dispatch queue.
CREATE INDEX "ix_direct_debits_pending" ON "direct_debits"("created_at") WHERE status = 'Pending';

-- CreateIndex
-- Hand-written: succeeded debits still waiting for settlement.
CREATE INDEX "ix_direct_debits_unsettled" ON "direct_debits"("merchant_id", "mode", "currency", "completed_at") WHERE status = 'Succeeded' AND settlement_id IS NULL;

-- CreateIndex
CREATE INDEX "direct_debits_settlement_id_idx" ON "direct_debits"("settlement_id");

-- CreateIndex
CREATE UNIQUE INDEX "ux_direct_debits_merchant_mode_idempotency_key" ON "direct_debits"("merchant_id", "mode", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "ux_direct_debits_merchant_mode_reference" ON "direct_debits"("merchant_id", "mode", "reference");

-- AddForeignKey
ALTER TABLE "mandates" ADD CONSTRAINT "mandates_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_debits" ADD CONSTRAINT "direct_debits_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_debits" ADD CONSTRAINT "direct_debits_mandate_id_fkey" FOREIGN KEY ("mandate_id") REFERENCES "mandates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "direct_debits" ADD CONSTRAINT "direct_debits_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------
-- Hand-written CHECK constraints, backing up the domain's own rules.
-- ---------------------------------------------------------------------------------------

ALTER TABLE "mandates" ADD CONSTRAINT "ck_mandates_max_amount_positive" CHECK (max_amount > 0);
ALTER TABLE "mandates" ADD CONSTRAINT "ck_mandates_currency_format" CHECK (currency ~ '^[A-Z]{3}$');
ALTER TABLE "mandates" ADD CONSTRAINT "ck_mandates_account_number_format" CHECK (account_number ~ '^[0-9]{10}$');
ALTER TABLE "mandates" ADD CONSTRAINT "ck_mandates_period" CHECK (ends_at IS NULL OR ends_at > starts_at);
-- Only an authorized mandate can ever have been debitable.
ALTER TABLE "mandates" ADD CONSTRAINT "ck_mandates_active_was_authorized" CHECK (status <> 'Active' OR authorized_at IS NOT NULL);
ALTER TABLE "mandates" ADD CONSTRAINT "ck_mandates_cancellation"
  CHECK ((status = 'Cancelled') = (cancelled_at IS NOT NULL) AND (cancelled_by IS NULL OR cancelled_by IN ('merchant', 'customer')));

ALTER TABLE "direct_debits" ADD CONSTRAINT "ck_direct_debits_amount_positive" CHECK (amount > 0);
ALTER TABLE "direct_debits" ADD CONSTRAINT "ck_direct_debits_fee_within_amount" CHECK (fee IS NULL OR (fee >= 0 AND fee <= amount));
-- A debit has a fee if and only if it succeeded, i.e. if and only if its money is in the ledger.
ALTER TABLE "direct_debits" ADD CONSTRAINT "ck_direct_debits_fee_iff_succeeded" CHECK ((status = 'Succeeded') = (fee IS NOT NULL));
ALTER TABLE "direct_debits" ADD CONSTRAINT "ck_direct_debits_settled_only_if_succeeded" CHECK (settlement_id IS NULL OR status = 'Succeeded');
