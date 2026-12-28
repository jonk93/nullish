-- The user who enables the automatic reconciliation of a wallet
--
-- With auto_reconcile, payments are booked without anyone confirming them, at a rate of 1 ZCHF for 1 CHF.
-- Someone has to answer for that choice: the scheduled sync runs as the user who made it, with their
-- permissions, and the audit logs name them. The user is therefore never set by the caller.
--
-- It only runs when auto_reconcile is written, so that deleting the user can empty the column.
CREATE OR REPLACE FUNCTION core.compute_bank_relation_auto_reconcile_by () RETURNS TRIGGER AS $$
BEGIN
  IF NOT NEW.auto_reconcile THEN
    NEW.auto_reconcile_by := NULL;
  ELSIF TG_OP = 'INSERT' OR NOT OLD.auto_reconcile OR OLD.auto_reconcile_by IS NULL THEN
    NEW.auto_reconcile_by := auth.current_user_id();
  ELSE
    NEW.auto_reconcile_by := OLD.auto_reconcile_by;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER compute_bank_relation_auto_reconcile_by
BEFORE INSERT OR UPDATE OF auto_reconcile ON core.bank_relations FOR EACH ROW
EXECUTE FUNCTION core.compute_bank_relation_auto_reconcile_by ();
