ALTER TABLE "core"."bank_relations"
ADD COLUMN "wallet_start_on" date;

--> statement-breakpoint
ALTER TABLE "banking"."movements"
ADD COLUMN "wallet_event" text;

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_wallet_currency" CHECK (
  ("wallet_address" IS NOT NULL) = ("currency" = 'ZCHF')
);

--> statement-breakpoint
ALTER TABLE "core"."bank_relations"
ADD CONSTRAINT "bank_relations_wallet_nonzero" CHECK (
  "wallet_address" <> '0x0000000000000000000000000000000000000000'
);
