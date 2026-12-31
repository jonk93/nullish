-- A draft references a client's credit without consuming it. Once opened, its
-- immutable lines are the allocations. Voiding releases those allocations.
CREATE OR REPLACE FUNCTION billing.check_line_editable () RETURNS TRIGGER AS $$
DECLARE
  invoice_status billing.invoice_status;
BEGIN
  IF TG_OP = 'DELETE' AND NOT core.organization_exists(OLD.organization_id) THEN
    RETURN OLD;
  END IF;
  -- Serialize every edit with opening the parent, including a concurrent insert.
  SELECT status INTO invoice_status FROM billing.invoices
  WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id) FOR NO KEY UPDATE;
  IF invoice_status != 'draft' THEN
    RAISE EXCEPTION 'Invoice % is % and its lines cannot be modified',
      COALESCE(NEW.invoice_id, OLD.invoice_id), invoice_status USING ERRCODE = 'R0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION ledger.check_credit_client () RETURNS TRIGGER AS $$
BEGIN
  IF NEW.client_id IS NOT NULL AND (
    NEW.credit <= 0 OR NEW.vat_rate_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM billing.clients c JOIN ledger.accounts a ON a.organization_id = c.organization_id
      WHERE c.id = NEW.client_id AND c.organization_id = NEW.organization_id
        AND a.id = NEW.account_id AND a.type = 'liability'
    )
  ) THEN
    RAISE EXCEPTION 'A customer credit needs a client of this organization and an untaxed liability credit'
      USING ERRCODE = 'R0001';
  END IF;
  IF TG_OP = 'UPDATE' AND
    (NEW.client_id, NEW.account_id, NEW.credit, NEW.currency, NEW.exchange_rate, NEW.journal_entry_id)
    IS DISTINCT FROM
    (OLD.client_id, OLD.account_id, OLD.credit, OLD.currency, OLD.exchange_rate, OLD.journal_entry_id)
    AND EXISTS (SELECT 1 FROM billing.lines WHERE set_off_posting_id = OLD.id)
  THEN
    RAISE EXCEPTION 'This customer credit is referenced by an invoice' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_credit_client
BEFORE INSERT OR UPDATE OF client_id,
account_id,
credit,
vat_rate_id,
currency,
exchange_rate,
journal_entry_id ON ledger.postings FOR EACH ROW
EXECUTE FUNCTION ledger.check_credit_client ();

CREATE FUNCTION billing.check_set_off_source () RETURNS TRIGGER AS $$
BEGIN
  IF NEW.type::text = 'setoff' THEN
    IF round(NEW.quantity * NEW.unit_price) <= 0 OR NOT EXISTS (
      SELECT 1 FROM ledger.postings p
      JOIN billing.invoices i ON i.id = NEW.invoice_id
      WHERE p.id = NEW.set_off_posting_id AND p.organization_id = NEW.organization_id
        AND p.account_id = NEW.account_id AND p.client_id = i.client_id
        AND p.currency = i.currency AND p.credit > 0
    ) THEN
      RAISE EXCEPTION 'A set-off needs a positive amount and a matching credit of the invoice client'
        USING ERRCODE = 'R0001';
    END IF;
  ELSIF NEW.set_off_posting_id IS NOT NULL THEN
    RAISE EXCEPTION 'Only a set-off can apply a customer credit' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_set_off_source
BEFORE INSERT OR UPDATE ON billing.lines FOR EACH ROW
EXECUTE FUNCTION billing.check_set_off_source ();

-- Only the original draft being edited counts against its own preview. Other
-- drafts never reserve a credit. An uncollectible invoice retains its offsets.
CREATE FUNCTION billing.credit_used (source_id uuid, draft_id uuid DEFAULT NULL) RETURNS numeric AS $$
  SELECT COALESCE(sum(round(l.quantity * l.unit_price)), 0)
  FROM billing.lines l JOIN billing.invoices i ON i.id = l.invoice_id
  WHERE l.set_off_posting_id = source_id
    AND (i.status NOT IN ('draft', 'void') OR i.id = draft_id);
$$ LANGUAGE sql STABLE;

-- Prevent moving already-applied credits into a different reporting period.
CREATE FUNCTION ledger.check_credit_date () RETURNS TRIGGER AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ledger.postings p JOIN billing.lines l ON l.set_off_posting_id = p.id
    JOIN billing.invoices i ON i.id = l.invoice_id
    WHERE p.journal_entry_id = OLD.id AND i.status <> 'draft'
  ) THEN
    RAISE EXCEPTION 'The date of an invoiced customer credit cannot change' USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER enforce_credit_date
BEFORE UPDATE OF valid_on ON ledger.journal_entries FOR EACH ROW WHEN (NEW.valid_on IS DISTINCT FROM OLD.valid_on)
EXECUTE FUNCTION ledger.check_credit_date ();

-- A rate used only on a line or posting is just as historical as a header rate.
CREATE OR REPLACE FUNCTION core.check_vat_rates_immutable () RETURNS TRIGGER AS $$
DECLARE
  amounts_changed boolean := (NEW.type, NEW.rate, NEW.net_rate)
    IS DISTINCT FROM (OLD.type, OLD.rate, OLD.net_rate);
BEGIN
  -- Drafts can still be reclassified. The tax amounts follow the existing
  -- header rule and are fixed as soon as a rate is selected.
  -- Validity windows can be maintained, but moving a rate between the
  -- pre-2024 and current declaration columns changes historical returns.
  IF NOT amounts_changed AND NEW.declaration_box IS NOT DISTINCT FROM OLD.declaration_box
    AND (NEW.start_on < DATE '2024-01-01') = (OLD.start_on < DATE '2024-01-01') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM ledger.postings WHERE vat_rate_id = OLD.id)
    OR EXISTS (
      SELECT 1 FROM billing.invoices i
      WHERE (amounts_changed OR i.status <> 'draft')
        AND (i.vat_rate_id = OLD.id OR EXISTS (
          SELECT 1 FROM billing.lines l WHERE l.invoice_id = i.id AND l.vat_rate_id = OLD.id
        ))
    )
  THEN
    RAISE EXCEPTION 'type/rate/netRate cannot be changed once an invoice uses this rate (row %)', OLD.id
      USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- A payment, write-off or reversal carries the rate of an existing invoice share.
-- Only a rate already booked on this invoice inherits the issue date. A new VAT
-- posting must still be valid under the methods of its own fiscal year.
CREATE OR REPLACE FUNCTION ledger.assert_posting_vat_methods (p_posting_id uuid) RETURNS void AS $$
  SELECT ledger.assert_vat_rate_methods(p.organization_id, p.vat_rate_id, COALESCE((
    SELECT invoice.issue_on
    FROM billing.invoice_journal_entries link
    JOIN billing.invoices invoice ON invoice.id = link.invoice_id
    JOIN billing.invoice_journal_entries opening
      ON opening.invoice_id = invoice.id AND opening.type = 'open'
    WHERE link.journal_entry_id = p.journal_entry_id
      AND link.type IN ('payment', 'uncollectible', 'void')
      AND invoice.organization_id = p.organization_id
      AND EXISTS (
        SELECT 1 FROM ledger.postings original
        WHERE original.journal_entry_id = opening.journal_entry_id
          AND original.vat_rate_id = p.vat_rate_id
      )
  ), entry.valid_on))
  FROM ledger.postings p
  JOIN ledger.journal_entries entry ON entry.id = p.journal_entry_id
  WHERE p.id = p_posting_id AND p.vat_rate_id IS NOT NULL;
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION ledger.check_posting_vat_rate_methods () RETURNS TRIGGER AS $$
BEGIN
  PERFORM ledger.assert_posting_vat_methods(NEW.id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ledger.check_journal_entry_vat_rate_methods () RETURNS TRIGGER AS $$
BEGIN
  PERFORM ledger.assert_posting_vat_methods(id)
  FROM ledger.postings
  WHERE journal_entry_id = NEW.id AND vat_rate_id IS NOT NULL;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- The invoice link is inserted after its postings. Re-read the final posting
-- at commit, skipping rows that were deleted or replaced in the transaction.
DROP TRIGGER enforce_posting_vat_rate_methods ON ledger.postings;

CREATE CONSTRAINT TRIGGER enforce_invoice_posting_vat_rate_methods
AFTER INSERT OR UPDATE OF vat_rate_id,
journal_entry_id ON ledger.postings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.vat_rate_id IS NOT NULL)
EXECUTE FUNCTION ledger.check_posting_vat_rate_methods ();

-- Invoice journals identify the debtor and VAT legs by their system accounts.
-- Remapping an account already used in an invoice would rewrite that history.
CREATE FUNCTION billing.protect_invoice_accounts () RETURNS TRIGGER AS $$
BEGIN
  IF (OLD.purpose IN ('debtor', 'vat_tax_due', 'vat_remuneration_received')
      OR NEW.purpose IN ('debtor', 'vat_tax_due', 'vat_remuneration_received'))
     AND EXISTS (
       SELECT 1 FROM ledger.postings p
       JOIN billing.invoice_journal_entries j ON j.journal_entry_id = p.journal_entry_id
       WHERE p.account_id IN (OLD.account_id, NEW.account_id)
     ) THEN
    RAISE EXCEPTION 'Cannot remap a debtor or VAT control account already used in an invoice journal'
      USING ERRCODE = 'R0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER protect_invoice_accounts
BEFORE UPDATE OF purpose,
account_id ON ledger.system_accounts FOR EACH ROW WHEN (
  OLD.purpose <> NEW.purpose
  OR OLD.account_id <> NEW.account_id
)
EXECUTE FUNCTION billing.protect_invoice_accounts ();
