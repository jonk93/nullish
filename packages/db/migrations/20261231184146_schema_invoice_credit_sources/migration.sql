ALTER TABLE "ledger"."postings"
ADD COLUMN "client_id" uuid;

--> statement-breakpoint
ALTER TABLE "billing"."lines"
ADD COLUMN "set_off_posting_id" uuid;

--> statement-breakpoint
CREATE INDEX "postings_client_idx" ON "ledger"."postings" ("client_id")
WHERE
  "client_id" IS NOT NULL;

--> statement-breakpoint
CREATE INDEX "lines_set_off_posting_idx" ON "billing"."lines" ("set_off_posting_id")
WHERE
  "set_off_posting_id" IS NOT NULL;

--> statement-breakpoint
ALTER TABLE "ledger"."postings"
ADD CONSTRAINT "postings_client_id_clients_id_fkey" FOREIGN KEY ("client_id") REFERENCES "billing"."clients" ("id");

--> statement-breakpoint
ALTER TABLE "billing"."lines"
ADD CONSTRAINT "lines_set_off_posting_id_postings_id_fkey" FOREIGN KEY ("set_off_posting_id") REFERENCES "ledger"."postings" ("id");
