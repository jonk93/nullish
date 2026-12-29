CREATE TABLE "banking"."movement_documents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL,
  "movement_id" uuid NOT NULL,
  "file_name" text NOT NULL,
  "content_type" text NOT NULL,
  "size" integer NOT NULL,
  "sha256" char(64) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  CONSTRAINT "movement_documents_size" CHECK (
    "size" > 0
    AND "size" <= 5242880
  ),
  CONSTRAINT "movement_documents_file_name" CHECK (length("file_name") BETWEEN 1 AND 255),
  CONSTRAINT "movement_documents_sha256_format" CHECK ("sha256" ~ '^[0-9a-f]{64}$')
);

--> statement-breakpoint
ALTER TABLE "banking"."movement_documents" ENABLE ROW LEVEL SECURITY;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
DROP CONSTRAINT "bank_relations_iban_or_wallet";

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD COLUMN "card_last4" text;

--> statement-breakpoint
CREATE UNIQUE INDEX "movement_documents_movement_sha256_uidx" ON "banking"."movement_documents" ("movement_id", "sha256");

--> statement-breakpoint
ALTER TABLE "banking"."movement_documents"
ADD CONSTRAINT "movement_documents_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "core"."organizations" ("id") ON DELETE CASCADE;

--> statement-breakpoint
ALTER TABLE "banking"."movement_documents"
ADD CONSTRAINT "movement_documents_movement_id_movements_id_fkey" FOREIGN KEY ("movement_id") REFERENCES "banking"."movements" ("id");

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_iban_wallet_or_card" CHECK (
  num_nonnulls ("iban", "wallet_address", "card_last4") = 1
);

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_card_last4_format" CHECK ("card_last4" ~ '^[0-9]{4}$');

--> statement-breakpoint
CREATE POLICY "movement_documents_select_policy" ON "banking"."movement_documents" AS PERMISSIVE FOR
SELECT
  TO "authenticated_user" USING (
    "banking"."movement_documents"."organization_id" IN (
      SELECT
        organization_id
      FROM
        core.memberships
      WHERE
        user_id = auth.current_user_id ()
    )
  );

--> statement-breakpoint
CREATE POLICY "movement_documents_update_policy" ON "banking"."movement_documents" AS PERMISSIVE
FOR UPDATE
  TO "authenticated_user" USING (
    "banking"."movement_documents"."organization_id" IN (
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
CREATE POLICY "movement_documents_delete_policy" ON "banking"."movement_documents" AS PERMISSIVE FOR DELETE TO "authenticated_user" USING (
  "banking"."movement_documents"."organization_id" IN (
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
CREATE POLICY "movement_documents_insert_policy" ON "banking"."movement_documents" AS PERMISSIVE FOR INSERT TO "authenticated_user"
WITH
  CHECK (
    "banking"."movement_documents"."organization_id" IN (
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
CREATE POLICY "movement_documents_subscription_policy" ON "banking"."movement_documents" AS RESTRICTIVE FOR ALL TO "authenticated_user" USING (
  subscription.organization_subscription_is_valid ("banking"."movement_documents"."organization_id")
)
WITH
  CHECK (
    subscription.organization_subscription_is_valid ("banking"."movement_documents"."organization_id")
  );
