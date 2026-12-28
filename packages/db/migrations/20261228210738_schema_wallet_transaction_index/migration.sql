CREATE INDEX "movements_wallet_transaction_idx" ON "banking"."movements" ("bank_relation_id", "bank_reference")
WHERE
  "wallet_event" IS NOT NULL;
