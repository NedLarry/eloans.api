-- CreateEnum
CREATE TYPE "LoanApprovalStatus" AS ENUM ('Initiated', 'Approved', 'Disbursed', 'PendingRepayment', 'Repaid');

-- CreateEnum
CREATE TYPE "WalletTransactionType" AS ENUM ('Funding', 'Disbursement', 'Repayment', 'Withdrawal');

-- CreateEnum
CREATE TYPE "AuditOutcome" AS ENUM ('Success', 'Denied', 'Failure');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "user_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "normalized_email" TEXT NOT NULL,
    "email_confirmed" BOOLEAN NOT NULL DEFAULT false,
    "password_hash" TEXT NOT NULL,
    "security_stamp" TEXT NOT NULL,
    "phone_number" TEXT,
    "first_name" TEXT NOT NULL,
    "last_name" TEXT NOT NULL,
    "bvn" TEXT,
    "nin" TEXT,
    "refresh_token_hash" TEXT,
    "refresh_token_expires_at" TIMESTAMPTZ(6),
    "wallet_created" BOOLEAN DEFAULT false,
    "state_of_residence" TEXT,
    "employment_status" TEXT,
    "is_blacklisted" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "roles" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_roles" (
    "user_id" UUID NOT NULL,
    "role_id" INTEGER NOT NULL,

    CONSTRAINT "user_roles_pkey" PRIMARY KEY ("user_id","role_id")
);

-- CreateTable
CREATE TABLE "loan_requests" (
    "id" SERIAL NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "amount_to_pay_back" DECIMAL(18,2) NOT NULL,
    "amount_repaid" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "payback_date" TIMESTAMPTZ(6) NOT NULL,
    "loan_purpose" TEXT,
    "loan_type" TEXT,
    "approved_by" TEXT,
    "approved_by_user_id" UUID,
    "disbursed_at" TIMESTAMPTZ(6),
    "repaid_at" TIMESTAMPTZ(6),
    "seven_day_notice_sent_at" TIMESTAMPTZ(6),
    "three_day_notice_sent_at" TIMESTAMPTZ(6),
    "twenty_four_hour_notice_sent_at" TIMESTAMPTZ(6),
    "overdue_accrual_days" INTEGER NOT NULL DEFAULT 0,
    "overdue_charge" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "last_overdue_accrual_on" DATE,
    "final_amount_to_pay" DECIMAL(18,2),
    "final_amount_set_at" TIMESTAMPTZ(6),
    "overdue_notice_sent_at" TIMESTAMPTZ(6),
    "final_amount_notice_sent_at" TIMESTAMPTZ(6),
    "status" "LoanApprovalStatus" NOT NULL DEFAULT 'Initiated',
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "loan_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "blacklist_entries" (
    "id" SERIAL NOT NULL,
    "user_id" UUID NOT NULL,
    "user_email" TEXT,
    "reason" TEXT NOT NULL,
    "loan_request_id" INTEGER,
    "amount_outstanding" DECIMAL(18,2),
    "days_overdue" INTEGER NOT NULL,
    "lifted_at" TIMESTAMPTZ(6),
    "lifted_by" TEXT,
    "lifted_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "blacklist_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallet_accounts" (
    "id" SERIAL NOT NULL,
    "provider_created_at" TIMESTAMPTZ(6),
    "account_holder_id" TEXT,
    "account_ref" TEXT,
    "bvn" TEXT,
    "account_name" TEXT,
    "currency" TEXT,
    "bank_name" TEXT,
    "bank_account_number" TEXT,
    "bank_account_name" TEXT,
    "callback_url" TEXT,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "wallet_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallets" (
    "id" SERIAL NOT NULL,
    "wallet_identifier" TEXT NOT NULL,
    "balance" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "user_id" UUID NOT NULL,
    "wallet_account_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wallet_transactions" (
    "id" BIGSERIAL NOT NULL,
    "transact_amount" DECIMAL(18,2) NOT NULL,
    "from_user_id" UUID NOT NULL,
    "to_user_id" UUID NOT NULL,
    "type" "WalletTransactionType" NOT NULL,
    "reference" TEXT,
    "narration" TEXT,
    "loan_request_id" INTEGER,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "wallet_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "banks" (
    "id" SERIAL NOT NULL,
    "bank_code" TEXT NOT NULL,
    "bank_name" TEXT,
    "account_number" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "banks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transaction_pins" (
    "id" SERIAL NOT NULL,
    "user_id" UUID NOT NULL,
    "pin_hash" TEXT NOT NULL,
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_out_until" TIMESTAMPTZ(6),
    "last_used_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "transaction_pins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_verifications" (
    "id" SERIAL NOT NULL,
    "email" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "last_sent_at" TIMESTAMPTZ(6),
    "send_count" INTEGER NOT NULL DEFAULT 0,
    "confirmed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "email_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_trails" (
    "id" BIGSERIAL NOT NULL,
    "action" TEXT NOT NULL,
    "outcome" "AuditOutcome" NOT NULL,
    "user_id" TEXT,
    "user_email" TEXT,
    "user_roles" TEXT,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "http_method" TEXT,
    "path" TEXT,
    "correlation_id" TEXT,
    "entity_type" TEXT,
    "entity_id" TEXT,
    "amount" DECIMAL(18,2),
    "reference" TEXT,
    "status_message" TEXT,
    "request_snapshot" TEXT,
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "modified_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "initiated_by" TEXT,
    "last_modified_by" TEXT,

    CONSTRAINT "audit_trails_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_normalized_email_key" ON "users"("normalized_email");

-- CreateIndex
CREATE INDEX "users_email_confirmed_idx" ON "users"("email_confirmed");

-- CreateIndex
CREATE INDEX "users_wallet_created_idx" ON "users"("wallet_created");

-- CreateIndex
CREATE UNIQUE INDEX "roles_name_key" ON "roles"("name");

-- CreateIndex
CREATE INDEX "loan_requests_status_idx" ON "loan_requests"("status");

-- CreateIndex
CREATE INDEX "loan_requests_approved_by_user_id_idx" ON "loan_requests"("approved_by_user_id");

-- CreateIndex
CREATE INDEX "loan_requests_user_id_idx" ON "loan_requests"("user_id");

-- CreateIndex
CREATE INDEX "blacklist_entries_user_id_idx" ON "blacklist_entries"("user_id");

-- CreateIndex
CREATE INDEX "blacklist_entries_lifted_at_idx" ON "blacklist_entries"("lifted_at");

-- CreateIndex
CREATE INDEX "wallet_accounts_user_id_idx" ON "wallet_accounts"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallets_wallet_identifier_key" ON "wallets"("wallet_identifier");

-- CreateIndex
CREATE UNIQUE INDEX "wallets_user_id_key" ON "wallets"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallets_wallet_account_id_key" ON "wallets"("wallet_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_transactions_reference_key" ON "wallet_transactions"("reference");

-- CreateIndex
CREATE INDEX "wallet_transactions_from_user_id_idx" ON "wallet_transactions"("from_user_id");

-- CreateIndex
CREATE INDEX "wallet_transactions_to_user_id_idx" ON "wallet_transactions"("to_user_id");

-- CreateIndex
CREATE INDEX "wallet_transactions_loan_request_id_idx" ON "wallet_transactions"("loan_request_id");

-- CreateIndex
CREATE INDEX "banks_user_id_idx" ON "banks"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "transaction_pins_user_id_key" ON "transaction_pins"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "email_verifications_email_key" ON "email_verifications"("email");

-- CreateIndex
CREATE INDEX "audit_trails_user_id_idx" ON "audit_trails"("user_id");

-- CreateIndex
CREATE INDEX "audit_trails_action_idx" ON "audit_trails"("action");

-- CreateIndex
CREATE INDEX "audit_trails_created_at_idx" ON "audit_trails"("created_at");

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "loan_requests" ADD CONSTRAINT "loan_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_accounts" ADD CONSTRAINT "wallet_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_wallet_account_id_fkey" FOREIGN KEY ("wallet_account_id") REFERENCES "wallet_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_from_user_id_fkey" FOREIGN KEY ("from_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_to_user_id_fkey" FOREIGN KEY ("to_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wallet_transactions" ADD CONSTRAINT "wallet_transactions_loan_request_id_fkey" FOREIGN KEY ("loan_request_id") REFERENCES "loan_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "banks" ADD CONSTRAINT "banks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transaction_pins" ADD CONSTRAINT "transaction_pins_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
