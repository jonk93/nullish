-- The money of a bank relation is booked on its ledger account. A bank account and a wallet hold
-- money, so their account is an asset. A credit card is money owed to its issuer until the bill is
-- paid, so its account is a liability. As before, the account belongs to the same organization and
-- has no child accounts.
CREATE OR REPLACE FUNCTION core.check_bank_relation_ledger_account () RETURNS TRIGGER AS $$
DECLARE
  expected_type TEXT := CASE WHEN NEW.card_last4 IS NULL THEN 'asset' ELSE 'liability' END;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM ledger.accounts
    WHERE id = NEW.account_id
      AND organization_id = NEW.organization_id
      AND type::text = expected_type
  ) THEN
    RAISE EXCEPTION 'Account % is not % account of the organization of bank account %',
      NEW.account_id,
      CASE WHEN expected_type = 'asset' THEN 'an asset' ELSE 'a liability' END,
      NEW.id
      USING ERRCODE = 'R0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM ledger.accounts
    WHERE parent_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'Account % has child accounts and cannot be the ledger account of bank account %',
      NEW.account_id, NEW.id
      USING ERRCODE = 'R0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

--> statement-breakpoint
-- Also checked when an account becomes a card, or stops being one.
CREATE OR REPLACE TRIGGER enforce_bank_relation_ledger_account
BEFORE INSERT OR UPDATE OF account_id,
card_last4 ON core.bank_relations FOR EACH ROW
EXECUTE FUNCTION core.check_bank_relation_ledger_account ();
