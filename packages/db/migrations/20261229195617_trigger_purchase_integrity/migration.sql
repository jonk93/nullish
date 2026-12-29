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

-- A purchase is reversed, never removed with its settlements except on permanent
-- organization deletion. A payment fixes the terms used by the clearing postings.
CREATE FUNCTION billing.protect_purchase () RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF core.organization_exists(OLD.organization_id) THEN
      RAISE EXCEPTION 'A purchase cannot be deleted. Void it instead' USING ERRCODE = 'R0001';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void purchase cannot be changed' USING ERRCODE = 'R0001';
  END IF;
  IF (OLD.currency, OLD.exchange_rate, OLD.clearing_account_id, OLD.paid)
     IS DISTINCT FROM (NEW.currency, NEW.exchange_rate, NEW.clearing_account_id, NEW.paid)
     AND EXISTS (SELECT 1 FROM billing.purchase_settlements WHERE purchase_id = OLD.id) THEN
    RAISE EXCEPTION 'A payment has fixed the currency, exchange rate, clearing account and kind of this purchase' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER protect_purchase
BEFORE UPDATE OR DELETE ON billing.purchases FOR EACH ROW
EXECUTE FUNCTION billing.protect_purchase ();

-- Original and reversal entries, accounts and tax rate must belong to this organization.
-- A valid booking includes the actual expense posting and, when void, its exact reversal.
CREATE OR REPLACE FUNCTION billing.assert_purchase_booking (p_purchase_id uuid) RETURNS void AS $$
DECLARE
  p billing.purchases%ROWTYPE;
  entry ledger.journal_entries%ROWTYPE;
  booked numeric;
  settled numeric;
BEGIN
  SELECT * INTO p FROM billing.purchases WHERE id = p_purchase_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT * INTO entry FROM ledger.journal_entries WHERE id = p.journal_entry_id;
  IF entry.organization_id IS DISTINCT FROM p.organization_id THEN
    RAISE EXCEPTION 'The purchase must belong to the same organization as its journal entry' USING ERRCODE = 'R0001';
  END IF;
  IF entry.valid_on IS DISTINCT FROM p.issued_on THEN
    RAISE EXCEPTION 'The journal entry of a purchase is dated on the day of the purchase: correct the purchase instead' USING ERRCODE = 'R0001';
  END IF;

  SELECT COALESCE(SUM(credit - debit), 0) INTO booked FROM ledger.postings
  WHERE journal_entry_id = p.journal_entry_id AND account_id = p.clearing_account_id
    AND currency = p.currency AND exchange_rate = p.exchange_rate;
  IF booked <> p.amount THEN
    RAISE EXCEPTION 'The journal entry of a purchase credits its clearing account with its amount: correct the purchase instead' USING ERRCODE = 'R0001';
  END IF;

  -- The postings already enforce account and VAT ownership. Match the source line
  -- (gross amount), not a generated tax posting.
  IF NOT EXISTS (
    SELECT 1 FROM ledger.postings
    WHERE journal_entry_id = p.journal_entry_id AND account_id = p.expense_account_id
      AND currency = p.currency AND exchange_rate = p.exchange_rate AND debit = p.amount
      AND vat_rate_id IS NOT DISTINCT FROM p.vat_rate_id
  ) THEN
    RAISE EXCEPTION 'The expense account, amount and VAT rate must match the purchase booking' USING ERRCODE = 'R0001';
  END IF;

  SELECT COALESCE(SUM(amount), 0) INTO settled FROM billing.purchase_settlements WHERE purchase_id = p.id;
  IF settled > p.amount THEN
    RAISE EXCEPTION 'Movements cannot pay more than the amount of a purchase' USING ERRCODE = 'R0001';
  END IF;
  IF p.status = 'void' AND settled > 0 THEN
    RAISE EXCEPTION 'A purchase with payments cannot be void' USING ERRCODE = 'R0001';
  END IF;
  IF (p.status = 'settled') <> (settled = p.amount) THEN
    RAISE EXCEPTION 'A purchase is settled when movements have paid its whole amount, and only then' USING ERRCODE = 'R0001';
  END IF;

  IF p.status = 'void' THEN
    IF p.void_journal_entry_id = p.journal_entry_id OR NOT EXISTS (
      SELECT 1 FROM ledger.journal_entries WHERE id = p.void_journal_entry_id
        AND organization_id = p.organization_id AND valid_on = p.issued_on
    ) OR EXISTS (
      SELECT 1 FROM ledger.postings WHERE journal_entry_id IN (p.journal_entry_id, p.void_journal_entry_id)
      GROUP BY account_id, currency, exchange_rate, vat_rate_id HAVING sum(debit - credit) <> 0
    ) THEN
      RAISE EXCEPTION 'A void purchase requires a separate reversal on the same date in the same organization' USING ERRCODE = 'R0001';
    END IF;
  END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION billing.check_purchase_postings () RETURNS TRIGGER AS $$
BEGIN
  PERFORM billing.assert_purchase_booking(id) FROM billing.purchases
  WHERE COALESCE(NEW.journal_entry_id, OLD.journal_entry_id) IN (journal_entry_id, void_journal_entry_id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION billing.check_purchase_journal_entry () RETURNS TRIGGER AS $$
BEGIN
  PERFORM billing.assert_purchase_booking(id) FROM billing.purchases
  WHERE NEW.id IN (journal_entry_id, void_journal_entry_id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- A settlement is recorded before reconciliation completes. At commit the outgoing
-- movement must be booked and debit the exact allocations to this clearing account.
CREATE OR REPLACE FUNCTION billing.check_purchase_settlement_total () RETURNS TRIGGER AS $$
DECLARE
  p billing.purchases%ROWTYPE;
  allocation_count bigint;
  posting_count bigint;
BEGIN
  -- Serialize claims against both sides of a payment, even for direct SQL writers.
  PERFORM 1 FROM banking.movements WHERE id = NEW.movement_id FOR NO KEY UPDATE;
  SELECT * INTO p FROM billing.purchases WHERE id = NEW.purchase_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM billing.assert_purchase_booking(p.id);

  -- One line per allocation. A separate rounding line can share its account and currency.
  SELECT count(*) INTO allocation_count FROM billing.purchase_settlements s
  JOIN billing.purchases b ON b.id = s.purchase_id
  WHERE s.movement_id = NEW.movement_id AND s.amount = NEW.amount AND b.clearing_account_id = p.clearing_account_id
    AND b.currency = p.currency AND b.exchange_rate = p.exchange_rate;

  SELECT count(*) INTO posting_count FROM banking.movements m
  JOIN banking.movement_journal_entries j ON j.movement_id = m.id
  JOIN ledger.postings l ON l.journal_entry_id = j.journal_entry_id
  WHERE m.id = NEW.movement_id AND m.status = 'reconciled' AND m.amount < 0
    AND l.debit = NEW.amount AND l.account_id = p.clearing_account_id AND l.currency = p.currency AND l.exchange_rate = p.exchange_rate;

  IF posting_count < allocation_count THEN
    RAISE EXCEPTION 'A payment must be reconciled against its purchases on their clearing accounts' USING ERRCODE = 'R0001';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- Removing the link would also lift the ledger's protection of the payment postings.
CREATE FUNCTION billing.protect_purchase_payment () RETURNS TRIGGER AS $$
BEGIN
  IF core.organization_exists(OLD.organization_id) THEN
    PERFORM 1 FROM banking.movements WHERE id = OLD.movement_id FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM billing.purchase_settlements WHERE movement_id = OLD.movement_id) THEN
      RAISE EXCEPTION 'A purchase payment cannot be unlinked' USING ERRCODE = 'R0001';
    END IF;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER protect_purchase_payment
BEFORE DELETE ON banking.movement_journal_entries FOR EACH ROW
EXECUTE FUNCTION billing.protect_purchase_payment ();
