-- A statement's balance belongs to one wallet on one chain. A different source needs a new
-- relation, otherwise a sync could start with a different wallet's balance and date.
CREATE OR REPLACE FUNCTION core.check_wallet_identity () RETURNS TRIGGER AS $$
BEGIN
  IF (OLD.wallet_address IS NOT NULL OR NEW.wallet_address IS NOT NULL)
     AND ROW(OLD.wallet_address, OLD.wallet_chain_id, OLD.wallet_savings, OLD.currency)
         IS DISTINCT FROM ROW(NEW.wallet_address, NEW.wallet_chain_id, NEW.wallet_savings, NEW.currency)
  THEN
    IF EXISTS (SELECT 1 FROM banking.statements WHERE bank_relation_id = OLD.id) THEN
      RAISE EXCEPTION 'This bank relation already has statements. Create a new relation for a different wallet.'
        USING ERRCODE = 'R0001';
    END IF;
    NEW.wallet_start_on := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER check_wallet_identity
BEFORE UPDATE OF wallet_address,
wallet_chain_id,
wallet_savings,
currency ON core.bank_relations FOR EACH ROW
EXECUTE FUNCTION core.check_wallet_identity ();
