-- The receipts of a bank movement are gone with their table: a file now belongs to a journal
-- entry, see ledger.journal_entry_files.
DROP FUNCTION banking.check_movement_document ();

-- A file inherits the organization of its journal entry. Neither the entry nor the storage key
-- changes: replacing a file means removing it and attaching the replacement.
CREATE FUNCTION ledger.check_journal_entry_file () RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'A file cannot be edited. Remove it and attach a new one.' USING ERRCODE = 'R0001';
  END IF;
  IF NEW.organization_id IS DISTINCT FROM (SELECT organization_id FROM ledger.journal_entries WHERE id = NEW.journal_entry_id) THEN
    RAISE EXCEPTION 'The file must belong to the same organization as its journal entry' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_journal_entry_file
BEFORE INSERT OR UPDATE ON ledger.journal_entry_files FOR EACH ROW
EXECUTE FUNCTION ledger.check_journal_entry_file ();

CREATE TRIGGER audit_log_trigger
AFTER INSERT OR DELETE ON ledger.journal_entry_files FOR EACH ROW
EXECUTE FUNCTION audit.log_changes ();

-- A purchase and the entry which books it say the same thing. Whatever changes one of them, at
-- the end of the transaction the entry is dated on the day of the purchase and credits its
-- clearing account with its amount, in its currency. Movements never pay more than its amount.
CREATE FUNCTION billing.assert_purchase_booking (p_purchase_id uuid) RETURNS void AS $$
DECLARE
  v_purchase billing.purchases%ROWTYPE;
  v_entry ledger.journal_entries%ROWTYPE;
  v_booked numeric;
  v_settled numeric;
BEGIN
  SELECT * INTO v_purchase FROM billing.purchases WHERE id = p_purchase_id;

  -- Removed with its organization.
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT * INTO v_entry FROM ledger.journal_entries WHERE id = v_purchase.journal_entry_id;

  IF v_entry.organization_id IS DISTINCT FROM v_purchase.organization_id THEN
    RAISE EXCEPTION 'The purchase must belong to the same organization as its journal entry' USING ERRCODE = 'R0001';
  END IF;

  IF v_entry.valid_on IS DISTINCT FROM v_purchase.issued_on THEN
    RAISE EXCEPTION 'The journal entry of a purchase is dated on the day of the purchase: correct the purchase instead' USING ERRCODE = 'R0001';
  END IF;

  SELECT COALESCE(SUM(credit - debit), 0) INTO v_booked
  FROM ledger.postings
  WHERE journal_entry_id = v_purchase.journal_entry_id
    AND account_id = v_purchase.clearing_account_id
    AND currency = v_purchase.currency;

  IF v_booked <> v_purchase.amount THEN
    RAISE EXCEPTION 'The journal entry of a purchase credits its clearing account with its amount: correct the purchase instead' USING ERRCODE = 'R0001';
  END IF;

  SELECT COALESCE(SUM(amount), 0) INTO v_settled
  FROM billing.purchase_settlements
  WHERE purchase_id = p_purchase_id;

  IF v_settled > v_purchase.amount THEN
    RAISE EXCEPTION 'Movements cannot pay more than the amount of a purchase' USING ERRCODE = 'R0001';
  END IF;

  IF (v_purchase.status = 'settled') <> (v_settled = v_purchase.amount) THEN
    RAISE EXCEPTION 'A purchase is settled when movements have paid its whole amount, and only then' USING ERRCODE = 'R0001';
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION billing.check_purchase () RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.organization_id <> OLD.organization_id
    OR NEW.journal_entry_id <> OLD.journal_entry_id
    OR (OLD.void_journal_entry_id IS NOT NULL AND NEW.void_journal_entry_id IS DISTINCT FROM OLD.void_journal_entry_id)
  ) THEN
    RAISE EXCEPTION 'The organization and the journal entries of a purchase cannot be changed' USING ERRCODE = 'R0001';
  END IF;

  PERFORM billing.assert_purchase_booking (NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER enforce_purchase
AFTER INSERT OR UPDATE ON billing.purchases
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION billing.check_purchase ();

CREATE FUNCTION billing.check_purchase_postings () RETURNS TRIGGER AS $$
DECLARE
  v_purchase_id uuid;
BEGIN
  SELECT id INTO v_purchase_id FROM billing.purchases
  WHERE journal_entry_id = COALESCE(NEW.journal_entry_id, OLD.journal_entry_id);

  IF FOUND THEN
    PERFORM billing.assert_purchase_booking (v_purchase_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER enforce_purchase_postings
AFTER INSERT OR UPDATE OR DELETE ON ledger.postings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION billing.check_purchase_postings ();

CREATE FUNCTION billing.check_purchase_journal_entry () RETURNS TRIGGER AS $$
DECLARE
  v_purchase_id uuid;
BEGIN
  SELECT id INTO v_purchase_id FROM billing.purchases WHERE journal_entry_id = NEW.id;

  IF FOUND THEN
    PERFORM billing.assert_purchase_booking (v_purchase_id);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER enforce_purchase_journal_entry
AFTER UPDATE ON ledger.journal_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION billing.check_purchase_journal_entry ();

-- A settlement links a purchase and a movement of its organization, and is never rewritten: what
-- a movement paid is as final as its booking.
CREATE FUNCTION billing.check_purchase_settlement () RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF core.organization_exists (OLD.organization_id) AND EXISTS (SELECT 1 FROM billing.purchases WHERE id = OLD.purchase_id) THEN
      RAISE EXCEPTION 'A settlement cannot be removed' USING ERRCODE = 'R0001';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'A settlement cannot be edited' USING ERRCODE = 'R0001';
  END IF;

  IF NEW.organization_id IS DISTINCT FROM (SELECT organization_id FROM billing.purchases WHERE id = NEW.purchase_id)
    OR NEW.organization_id IS DISTINCT FROM (SELECT organization_id FROM banking.movements WHERE id = NEW.movement_id) THEN
    RAISE EXCEPTION 'The settlement must belong to the same organization as its purchase and its movement' USING ERRCODE = 'R0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_purchase_settlement
BEFORE INSERT OR UPDATE OR DELETE ON billing.purchase_settlements FOR EACH ROW
EXECUTE FUNCTION billing.check_purchase_settlement ();

CREATE FUNCTION billing.check_purchase_settlement_total () RETURNS TRIGGER AS $$
BEGIN
  PERFORM billing.assert_purchase_booking (NEW.purchase_id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER enforce_purchase_settlement_total
AFTER INSERT ON billing.purchase_settlements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION billing.check_purchase_settlement_total ();

CREATE TRIGGER audit_log_trigger
AFTER INSERT OR UPDATE OR DELETE ON billing.purchases FOR EACH ROW
EXECUTE FUNCTION audit.log_changes ();

CREATE TRIGGER audit_log_trigger
AFTER INSERT OR DELETE ON billing.purchase_settlements FOR EACH ROW
EXECUTE FUNCTION audit.log_changes ();

-- Optimistic locking with version, and updated_at set on every update of a purchase, like the
-- other tables with audit fields.
CREATE TRIGGER assert_and_apply_audit_fields_on_update
BEFORE UPDATE ON billing.purchases FOR EACH ROW
EXECUTE FUNCTION core.assert_and_apply_audit_fields ();
