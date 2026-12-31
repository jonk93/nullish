-- A line of an invoice can name its own VAT rate and its own ledger account:
-- - both belong to the organization of the line;
-- - the account has no child accounts (postings are only allowed on accounts without children). Unlike
--   the income account of an invoice it can be of any type, e.g. a liability for a deposit passed on;
-- - a set-off (Verrechnung) settles the invoice after VAT with what the client is owed: it names the
--   liability account it settles and never a VAT rate.
CREATE OR REPLACE FUNCTION billing.check_line_references () RETURNS TRIGGER AS $$
BEGIN
  IF NEW.type::text = 'setoff' THEN
    IF NEW.account_id IS NULL THEN
      RAISE EXCEPTION 'The set-off line % needs the account it settles', NEW.id
        USING ERRCODE = 'R0001';
    END IF;

    IF NEW.vat_rate_id IS NOT NULL THEN
      RAISE EXCEPTION 'The set-off line % cannot have a VAT rate', NEW.id
        USING ERRCODE = 'R0001';
    END IF;
  END IF;

  IF NEW.vat_rate_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM core.vat_rates
    WHERE id = NEW.vat_rate_id
      AND organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'VAT rate % is not a rate of the organization of line %',
      NEW.vat_rate_id, NEW.id
      USING ERRCODE = 'R0001';
  END IF;

  IF NEW.account_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ledger.accounts
    WHERE id = NEW.account_id
      AND organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'Account % is not an account of the organization of line %',
      NEW.account_id, NEW.id
      USING ERRCODE = 'R0001';
  END IF;

  IF NEW.type::text = 'setoff' AND NOT EXISTS (
    SELECT 1 FROM ledger.accounts
    WHERE id = NEW.account_id
      AND type = 'liability'
  ) THEN
    RAISE EXCEPTION 'Account % is not a liability account and cannot be settled by the set-off line %',
      NEW.account_id, NEW.id
      USING ERRCODE = 'R0001';
  END IF;

  IF EXISTS (
    SELECT 1 FROM ledger.accounts
    WHERE parent_id = NEW.account_id
  ) THEN
    RAISE EXCEPTION 'Account % has child accounts and cannot be the account of line %',
      NEW.account_id, NEW.id
      USING ERRCODE = 'R0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_line_references
BEFORE INSERT OR UPDATE OF type, vat_rate_id, account_id ON billing.lines FOR EACH ROW
EXECUTE FUNCTION billing.check_line_references ();
