-- Redating an entry removes it from its original period. Check both periods, holding
-- their locks until commit so a concurrent close cannot slip between check and write.
CREATE OR REPLACE FUNCTION ledger.check_journal_entry_period_open () RETURNS TRIGGER AS $$
DECLARE
  target_date date;
  target_org_id uuid := COALESCE(NEW.organization_id, OLD.organization_id);
  matched_status ledger.period_status;
BEGIN
  IF TG_OP = 'DELETE' AND NOT core.organization_exists(OLD.organization_id) THEN
    RETURN OLD;
  END IF;

  FOR target_date IN SELECT DISTINCT d FROM (VALUES (OLD.valid_on), (NEW.valid_on)) AS dates(d) WHERE d IS NOT NULL ORDER BY d LOOP
    SELECT status INTO matched_status FROM ledger.periods
    WHERE organization_id = target_org_id AND target_date BETWEEN start_on AND end_on
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No period covers date % for organization %', target_date, target_org_id
        USING ERRCODE = 'R0001';
    END IF;
    IF matched_status = 'closed' THEN
      RAISE EXCEPTION 'Journal entry % falls within a closed period and cannot be inserted, modified, or deleted',
        COALESCE(NEW.id, OLD.id) USING ERRCODE = 'R0001';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
