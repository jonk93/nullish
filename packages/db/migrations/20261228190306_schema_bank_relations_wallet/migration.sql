ALTER TABLE "core"."bank_relations"
ADD COLUMN "wallet_address" text;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD COLUMN "wallet_chain_id" integer;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ALTER COLUMN "iban"
DROP NOT NULL;

--> statement-breakpoint
CREATE UNIQUE INDEX "bank_relations_org_wallet_uidx" ON "core"."bank_relations" (
  "organization_id",
  "wallet_chain_id",
  "wallet_address"
);

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_wallet_address_format" CHECK ("wallet_address" ~ '^0x[0-9a-f]{40}$');

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_iban_or_wallet" CHECK (num_nonnulls ("iban", "wallet_address") = 1);

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_wallet_chain" CHECK (
  num_nonnulls ("wallet_address", "wallet_chain_id") <> 1
);

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_invoice_iban_requires_iban" CHECK (
  "invoice_iban" IS NULL
  OR "iban" IS NOT NULL
);
