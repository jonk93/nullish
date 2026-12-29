CREATE TYPE "billing"."purchase_status" AS ENUM('open', 'settled', 'void');

--> statement-breakpoint
ALTER TYPE "ledger"."system_account_purpose_v2"
ADD VALUE 'expense_clearing' BEFORE 'default_income';

--> statement-breakpoint
CREATE TABLE "billing"."purchase_settlements" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL,
  "purchase_id" uuid NOT NULL,
  "movement_id" uuid NOT NULL,
  "amount" numeric(78, 0) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "purchase_settlements_amount_positive" CHECK ("amount" > 0)
);

--> statement-breakpoint
ALTER TABLE "billing"."purchase_settlements" ENABLE ROW LEVEL SECURITY;

--> statement-breakpoint
CREATE TABLE "billing"."purchases" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL,
  "supplier" text NOT NULL,
  "description" text,
  "issued_on" date NOT NULL,
  "due_on" date,
  "paid" boolean DEFAULT false NOT NULL,
  "amount" numeric(78, 0) NOT NULL,
  "vat_rate_id" uuid,
  "currency" varchar(20) NOT NULL,
  "exchange_rate" numeric(20, 10) DEFAULT '1' NOT NULL,
  "expense_account_id" uuid NOT NULL,
  "clearing_account_id" uuid NOT NULL,
  "journal_entry_id" uuid NOT NULL,
  "void_journal_entry_id" uuid,
  "payment_reference" text,
  "status" "billing"."purchase_status" DEFAULT 'open'::"billing"."purchase_status" NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "purchases_amount_positive" CHECK ("amount" > 0),
  CONSTRAINT "purchases_supplier" CHECK (length("supplier") BETWEEN 1 AND 200),
  CONSTRAINT "purchases_due_after_issue" CHECK (
    "due_on" IS NULL
    OR "due_on" >= "issued_on"
  ),
  CONSTRAINT "purchases_void" CHECK (
    ("status" = 'void') = ("void_journal_entry_id" IS NOT NULL)
  ),
  CONSTRAINT "purchases_accounts_differ" CHECK ("expense_account_id" <> "clearing_account_id")
);

--> statement-breakpoint
ALTER TABLE "billing"."purchases" ENABLE ROW LEVEL SECURITY;

--> statement-breakpoint
CREATE TABLE "ledger"."journal_entry_files" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL,
  "journal_entry_id" uuid NOT NULL,
  "file_name" text NOT NULL,
  "content_type" text NOT NULL,
  "size" integer NOT NULL,
  "sha256" char(64) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "journal_entry_files_size" CHECK (
    "size" > 0
    AND "size" <= 5242880
  ),
  CONSTRAINT "journal_entry_files_file_name" CHECK (length("file_name") BETWEEN 1 AND 255),
  CONSTRAINT "journal_entry_files_sha256_format" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);

--> statement-breakpoint
ALTER TABLE "ledger"."journal_entry_files" ENABLE ROW LEVEL SECURITY;

--> statement-breakpoint
DROP POLICY "movement_documents_select_policy" ON "banking"."movement_documents";

--> statement-breakpoint
DROP POLICY "movement_documents_update_policy" ON "banking"."movement_documents";

--> statement-breakpoint
DROP POLICY "movement_documents_delete_policy" ON "banking"."movement_documents";

--> statement-breakpoint
DROP POLICY "movement_documents_insert_policy" ON "banking"."movement_documents";

--> statement-breakpoint
DROP POLICY "movement_documents_subscription_policy" ON "banking"."movement_documents";

--> statement-breakpoint
DROP TABLE "banking"."movement_documents";

--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_settlements_purchase_movement_uidx" ON "billing"."purchase_settlements" ("purchase_id", "movement_id");

--> statement-breakpoint
CREATE INDEX "purchase_settlements_movement_idx" ON "billing"."purchase_settlements" ("movement_id");

--> statement-breakpoint
CREATE INDEX "purchases_organization_status_idx" ON "billing"."purchases" ("organization_id", "status");

--> statement-breakpoint
CREATE UNIQUE INDEX "purchases_journal_entry_uidx" ON "billing"."purchases" ("journal_entry_id");

--> statement-breakpoint
CREATE UNIQUE INDEX "purchases_void_journal_entry_uidx" ON "billing"."purchases" ("void_journal_entry_id");

--> statement-breakpoint
CREATE UNIQUE INDEX "journal_entry_files_entry_sha256_uidx" ON "ledger"."journal_entry_files" ("journal_entry_id", "sha256");

--> statement-breakpoint
ALTER TABLE "billing"."purchase_settlements"
ADD CONSTRAINT "purchase_settlements_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "core"."organizations" ("id") ON DELETE CASCADE;

--> statement-breakpoint
ALTER TABLE "billing"."purchase_settlements"
ADD CONSTRAINT "purchase_settlements_purchase_id_purchases_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "billing"."purchases" ("id") ON DELETE CASCADE;

--> statement-breakpoint
ALTER TABLE "billing"."purchase_settlements"
ADD CONSTRAINT "purchase_settlements_movement_id_movements_id_fkey" FOREIGN KEY ("movement_id") REFERENCES "banking"."movements" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "core"."organizations" ("id") ON DELETE CASCADE;

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_vat_rate_id_vat_rates_id_fkey" FOREIGN KEY ("vat_rate_id") REFERENCES "core"."vat_rates" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_currency_currencies_code_fkey" FOREIGN KEY ("currency") REFERENCES "core"."currencies" ("code");

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_expense_account_id_accounts_id_fkey" FOREIGN KEY ("expense_account_id") REFERENCES "ledger"."accounts" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_clearing_account_id_accounts_id_fkey" FOREIGN KEY ("clearing_account_id") REFERENCES "ledger"."accounts" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_journal_entry_id_journal_entries_id_fkey" FOREIGN KEY ("journal_entry_id") REFERENCES "ledger"."journal_entries" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."purchases"
ADD CONSTRAINT "purchases_void_journal_entry_id_journal_entries_id_fkey" FOREIGN KEY ("void_journal_entry_id") REFERENCES "ledger"."journal_entries" ("id");

--> statement-breakpoint
ALTER TABLE "ledger"."journal_entry_files"
ADD CONSTRAINT "journal_entry_files_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "core"."organizations" ("id") ON DELETE CASCADE;

--> statement-breakpoint
ALTER TABLE "ledger"."journal_entry_files"
ADD CONSTRAINT "journal_entry_files_journal_entry_id_journal_entries_id_fkey" FOREIGN KEY ("journal_entry_id") REFERENCES "ledger"."journal_entries" ("id");

--> statement-breakpoint
CREATE POLICY "purchase_settlements_select_policy" ON "billing"."purchase_settlements" AS PERMISSIVE FOR
SELECT
  TO "authenticated_user" USING (
    "billing"."purchase_settlements"."organization_id" IN (
      SELECT
        organization_id
      FROM
        core.memberships
      WHERE
        user_id = auth.current_user_id ()
    )
  );

--> statement-breakpoint
CREATE POLICY "purchase_settlements_update_policy" ON "billing"."purchase_settlements" AS PERMISSIVE
FOR UPDATE
  TO "authenticated_user" USING (
    "billing"."purchase_settlements"."organization_id" IN (
      SELECT
        m.organization_id
      FROM
        core.memberships m
        JOIN core.organizations o ON o.id = m.organization_id
      WHERE
        m.user_id = auth.current_user_id ()
        AND m.role IN ('admin', 'accountant')
        AND core.organization_is_not_deleted (o.deleted_at)
    )
  );

--> statement-breakpoint
CREATE POLICY "purchase_settlements_delete_policy" ON "billing"."purchase_settlements" AS PERMISSIVE FOR DELETE TO "authenticated_user" USING (
  "billing"."purchase_settlements"."organization_id" IN (
    SELECT
      m.organization_id
    FROM
      core.memberships m
      JOIN core.organizations o ON o.id = m.organization_id
    WHERE
      m.user_id = auth.current_user_id ()
      AND m.role IN ('admin', 'accountant')
      AND core.organization_is_not_deleted (o.deleted_at)
  )
);

--> statement-breakpoint
CREATE POLICY "purchase_settlements_insert_policy" ON "billing"."purchase_settlements" AS PERMISSIVE FOR INSERT TO "authenticated_user"
WITH
  CHECK (
    "billing"."purchase_settlements"."organization_id" IN (
      SELECT
        m.organization_id
      FROM
        core.memberships m
        JOIN core.organizations o ON o.id = m.organization_id
      WHERE
        m.user_id = auth.current_user_id ()
        AND m.role IN ('admin', 'accountant')
        AND core.organization_is_not_deleted (o.deleted_at)
    )
  );

--> statement-breakpoint
CREATE POLICY "purchase_settlements_subscription_policy" ON "billing"."purchase_settlements" AS RESTRICTIVE FOR ALL TO "authenticated_user" USING (
  subscription.organization_subscription_is_valid (
    "billing"."purchase_settlements"."organization_id"
  )
)
WITH
  CHECK (
    subscription.organization_subscription_is_valid (
      "billing"."purchase_settlements"."organization_id"
    )
  );

--> statement-breakpoint
CREATE POLICY "purchases_select_policy" ON "billing"."purchases" AS PERMISSIVE FOR
SELECT
  TO "authenticated_user" USING (
    "billing"."purchases"."organization_id" IN (
      SELECT
        organization_id
      FROM
        core.memberships
      WHERE
        user_id = auth.current_user_id ()
    )
  );

--> statement-breakpoint
CREATE POLICY "purchases_update_policy" ON "billing"."purchases" AS PERMISSIVE
FOR UPDATE
  TO "authenticated_user" USING (
    "billing"."purchases"."organization_id" IN (
      SELECT
        m.organization_id
      FROM
        core.memberships m
        JOIN core.organizations o ON o.id = m.organization_id
      WHERE
        m.user_id = auth.current_user_id ()
        AND m.role IN ('admin', 'accountant')
        AND core.organization_is_not_deleted (o.deleted_at)
    )
  );

--> statement-breakpoint
CREATE POLICY "purchases_delete_policy" ON "billing"."purchases" AS PERMISSIVE FOR DELETE TO "authenticated_user" USING (
  "billing"."purchases"."organization_id" IN (
    SELECT
      m.organization_id
    FROM
      core.memberships m
      JOIN core.organizations o ON o.id = m.organization_id
    WHERE
      m.user_id = auth.current_user_id ()
      AND m.role IN ('admin', 'accountant')
      AND core.organization_is_not_deleted (o.deleted_at)
  )
);

--> statement-breakpoint
CREATE POLICY "purchases_insert_policy" ON "billing"."purchases" AS PERMISSIVE FOR INSERT TO "authenticated_user"
WITH
  CHECK (
    "billing"."purchases"."organization_id" IN (
      SELECT
        m.organization_id
      FROM
        core.memberships m
        JOIN core.organizations o ON o.id = m.organization_id
      WHERE
        m.user_id = auth.current_user_id ()
        AND m.role IN ('admin', 'accountant')
        AND core.organization_is_not_deleted (o.deleted_at)
    )
  );

--> statement-breakpoint
CREATE POLICY "purchases_subscription_policy" ON "billing"."purchases" AS RESTRICTIVE FOR ALL TO "authenticated_user" USING (
  subscription.organization_subscription_is_valid ("billing"."purchases"."organization_id")
)
WITH
  CHECK (
    subscription.organization_subscription_is_valid ("billing"."purchases"."organization_id")
  );

--> statement-breakpoint
CREATE POLICY "journal_entry_files_select_policy" ON "ledger"."journal_entry_files" AS PERMISSIVE FOR
SELECT
  TO "authenticated_user" USING (
    "ledger"."journal_entry_files"."organization_id" IN (
      SELECT
        organization_id
      FROM
        core.memberships
      WHERE
        user_id = auth.current_user_id ()
    )
  );

--> statement-breakpoint
CREATE POLICY "journal_entry_files_update_policy" ON "ledger"."journal_entry_files" AS PERMISSIVE
FOR UPDATE
  TO "authenticated_user" USING (
    "ledger"."journal_entry_files"."organization_id" IN (
      SELECT
        m.organization_id
      FROM
        core.memberships m
        JOIN core.organizations o ON o.id = m.organization_id
      WHERE
        m.user_id = auth.current_user_id ()
        AND m.role IN ('admin', 'accountant')
        AND core.organization_is_not_deleted (o.deleted_at)
    )
  );

--> statement-breakpoint
CREATE POLICY "journal_entry_files_delete_policy" ON "ledger"."journal_entry_files" AS PERMISSIVE FOR DELETE TO "authenticated_user" USING (
  "ledger"."journal_entry_files"."organization_id" IN (
    SELECT
      m.organization_id
    FROM
      core.memberships m
      JOIN core.organizations o ON o.id = m.organization_id
    WHERE
      m.user_id = auth.current_user_id ()
      AND m.role IN ('admin', 'accountant')
      AND core.organization_is_not_deleted (o.deleted_at)
  )
);

--> statement-breakpoint
CREATE POLICY "journal_entry_files_insert_policy" ON "ledger"."journal_entry_files" AS PERMISSIVE FOR INSERT TO "authenticated_user"
WITH
  CHECK (
    "ledger"."journal_entry_files"."organization_id" IN (
      SELECT
        m.organization_id
      FROM
        core.memberships m
        JOIN core.organizations o ON o.id = m.organization_id
      WHERE
        m.user_id = auth.current_user_id ()
        AND m.role IN ('admin', 'accountant')
        AND core.organization_is_not_deleted (o.deleted_at)
    )
  );

--> statement-breakpoint
CREATE POLICY "journal_entry_files_subscription_policy" ON "ledger"."journal_entry_files" AS RESTRICTIVE FOR ALL TO "authenticated_user" USING (
  subscription.organization_subscription_is_valid ("ledger"."journal_entry_files"."organization_id")
)
WITH
  CHECK (
    subscription.organization_subscription_is_valid ("ledger"."journal_entry_files"."organization_id")
  );
