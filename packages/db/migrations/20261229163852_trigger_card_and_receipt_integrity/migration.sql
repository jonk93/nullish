-- A receipt inherits its movement's organization. The movement and the storage key never
-- change: replacing a receipt means deleting it and attaching the replacement.
CREATE FUNCTION banking.check_movement_document () RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'A receipt cannot be edited. Remove it and attach a new one.' USING ERRCODE = 'R0001';
  END IF;
  IF NEW.organization_id IS DISTINCT FROM (SELECT organization_id FROM banking.movements WHERE id = NEW.movement_id) THEN
    RAISE EXCEPTION 'The receipt must belong to the same organization as its movement' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_movement_document
BEFORE INSERT OR UPDATE ON banking.movement_documents FOR EACH ROW
EXECUTE FUNCTION banking.check_movement_document ();

CREATE TRIGGER audit_log_trigger
AFTER INSERT OR DELETE ON banking.movement_documents FOR EACH ROW
EXECUTE FUNCTION audit.log_changes ();

-- The balance sums all imported amounts in a single currency for a single card.
CREATE FUNCTION core.check_card_identity () RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM banking.statements WHERE bank_relation_id = OLD.id) THEN
    RAISE EXCEPTION 'This account already has statements. Create a new account for a different card or currency.' USING ERRCODE = 'R0001';
  END IF;
  IF NEW.card_last4 IS NOT NULL AND (
    EXISTS (SELECT 1 FROM core.billing_settings WHERE bank_relation_id = OLD.id)
    OR EXISTS (SELECT 1 FROM billing.client_billing_settings WHERE bank_relation_id = OLD.id)
  ) THEN
    RAISE EXCEPTION 'A billing account cannot become a credit card' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_card_identity
BEFORE UPDATE OF card_last4,
currency ON core.bank_relations FOR EACH ROW WHEN (
  (
    OLD.card_last4 IS NOT NULL
    OR NEW.card_last4 IS NOT NULL
  )
  AND (OLD.card_last4, OLD.currency) IS DISTINCT FROM (NEW.card_last4, NEW.currency)
)
EXECUTE FUNCTION core.check_card_identity ();

-- A credit card is a liability, not a destination for invoice payments. Share the row
-- lock with other readers so a concurrent edit cannot turn a billing account into a card.
CREATE FUNCTION core.check_payment_account () RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM core.bank_relations
    WHERE id = NEW.bank_relation_id AND organization_id = NEW.organization_id
      AND card_last4 IS NULL AND NOT wallet_savings
    FOR SHARE
  ) THEN
    RAISE EXCEPTION 'The payment account does not belong to the organization or cannot receive payments' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE TRIGGER enforce_billing_settings_bank_relation
BEFORE INSERT OR UPDATE OF bank_relation_id ON core.billing_settings FOR EACH ROW WHEN (NEW.bank_relation_id IS NOT NULL)
EXECUTE FUNCTION core.check_payment_account ();

CREATE OR REPLACE TRIGGER enforce_client_billing_settings_bank_relation
BEFORE INSERT OR UPDATE OF bank_relation_id ON billing.client_billing_settings FOR EACH ROW WHEN (NEW.bank_relation_id IS NOT NULL)
EXECUTE FUNCTION core.check_payment_account ();

DROP FUNCTION core.check_billing_settings_bank_relation ();

DROP FUNCTION billing.check_client_billing_settings_bank_relation ();
