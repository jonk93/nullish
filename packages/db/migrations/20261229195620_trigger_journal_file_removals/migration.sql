-- A storage deletion cannot be rolled back. Record it in the same transaction as
-- the metadata deletion, then remove the bytes after commit. Keep failures for
-- the scheduled worker. Only the server can access this queue, never API users.
CREATE TABLE system.journal_file_removals (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  journal_entry_id uuid NOT NULL,
  content_type text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX journal_file_removals_due_idx ON system.journal_file_removals (queued_at, id);

CREATE FUNCTION ledger.queue_journal_file_removal () RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO system.journal_file_removals (id, organization_id, journal_entry_id, content_type)
  VALUES (OLD.id, OLD.organization_id, OLD.journal_entry_id, OLD.content_type)
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = '';

CREATE TRIGGER queue_journal_file_removal
AFTER DELETE ON ledger.journal_entry_files FOR EACH ROW
EXECUTE FUNCTION ledger.queue_journal_file_removal ();
