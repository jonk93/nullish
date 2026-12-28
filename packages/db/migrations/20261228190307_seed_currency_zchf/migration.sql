-- Seed ZCHF (Frankencoin)
--
-- A stablecoin tracking the Swiss franc. It is not the franc itself: its rate to CHF is stated on each
-- movement like the one of any other currency.
-- Source: https://github.com/Frankencoin-ZCHF/Frankencoin
INSERT INTO
  core.currencies (code, type, decimals)
VALUES
  ('ZCHF', 'crypto', 18);
