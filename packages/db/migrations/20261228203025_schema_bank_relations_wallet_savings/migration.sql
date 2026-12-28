ALTER TABLE "core"."bank_relations"
ADD COLUMN "wallet_savings" boolean DEFAULT false NOT NULL;

--> statement-breakpoint
DROP INDEX "core"."bank_relations_org_wallet_uidx";

--> statement-breakpoint
CREATE UNIQUE INDEX "bank_relations_org_wallet_uidx" ON "core"."bank_relations" (
  "organization_id",
  "wallet_chain_id",
  "wallet_address",
  "wallet_savings"
);

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_wallet_savings_requires_wallet" CHECK (
  NOT "wallet_savings"
  OR "wallet_address" IS NOT NULL
);
