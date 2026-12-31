ALTER TYPE "billing"."line_type"
ADD VALUE 'setoff';

--> statement-breakpoint
ALTER TABLE "billing"."lines"
ADD COLUMN "vat_rate_id" uuid;

--> statement-breakpoint
ALTER TABLE "billing"."lines"
ADD COLUMN "account_id" uuid;

--> statement-breakpoint
ALTER TABLE "billing"."lines"
ADD CONSTRAINT "lines_vat_rate_id_vat_rates_id_fkey" FOREIGN KEY ("vat_rate_id") REFERENCES "core"."vat_rates" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."lines"
ADD CONSTRAINT "lines_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "ledger"."accounts" ("id");
