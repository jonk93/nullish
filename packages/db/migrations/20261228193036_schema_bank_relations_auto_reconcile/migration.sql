ALTER TABLE "core"."bank_relations"
ADD COLUMN "auto_reconcile" boolean DEFAULT false NOT NULL;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD COLUMN "auto_reconcile_by" text;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_auto_reconcile_by_users_id_fkey" FOREIGN KEY ("auto_reconcile_by") REFERENCES "auth"."users" ("id") ON DELETE SET NULL;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_auto_reconcile_requires_wallet" CHECK (
  NOT "auto_reconcile"
  OR "wallet_address" IS NOT NULL
);
