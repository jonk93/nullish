import { type DbUserContextArgs, type Tx, selectMany } from "@usenullish/nullish-db";
import { DbSchema } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { EngineError } from "../../errors";

type JournalFile = Records["Ledger"]["JournalFiles"]["Select"];
type FileKey = Pick<JournalFile, "journalEntryId" | "id">;
type FileArgs = FileKey & { tx: Tx };

export class JournalFileDuplicateError extends EngineError {}
export class JournalFileNotFoundError extends EngineError {}
export class JournalEntryWithFilesError extends EngineError {}

const files = DbSchema.Ledger.JournalFiles.JournalEntryFilesSchema;
const entries = DbSchema.Ledger.Journal.JournalEntriesSchema;
const schema = RecordsSchema.Ledger.JournalFilesSchema.SelectJournalEntryFilesSchema;

export const journalEntryOrganizationId = async ({
  tx,
  journalEntryId,
  forWrite = false,
}: {
  tx: Tx;
  journalEntryId: JournalFile["journalEntryId"];
  forWrite?: boolean;
}) => {
  const query = tx
    .select({ organizationId: entries.organizationId })
    .from(entries)
    .where(eq(entries.id, journalEntryId));

  // A locking read also applies the update policy of the entry, excluding read-only members.
  const [entry] = await (forWrite ? query.for("key share") : query);
  if (entry === undefined) {
    throw new JournalFileNotFoundError("Journal entry not found");
  }
  return entry.organizationId;
};

export const listJournalFiles = ({
  tx,
  journalEntryIds,
}: {
  tx: Tx;
  journalEntryIds: JournalFile["journalEntryId"][];
}): Promise<JournalFile[]> =>
  journalEntryIds.length === 0
    ? Promise.resolve([])
    : selectMany({
        tx,
        table: files,
        schema,
        where: inArray(files.journalEntryId, journalEntryIds),
        orderBy: [asc(files.createdAt), asc(files.id)],
      });

export const insertJournalFile = async ({
  tx,
  values,
}: {
  tx: Tx;
  values: Pick<
    JournalFile,
    "organizationId" | "journalEntryId" | "fileName" | "contentType" | "size" | "sha256"
  >;
}): Promise<JournalFile> => {
  const [row] = await tx
    .insert(files)
    .values(values)
    .onConflictDoNothing({ target: [files.journalEntryId, files.sha256] })
    .returning();
  if (row === undefined) {
    throw new JournalFileDuplicateError("This file is already attached to the journal entry");
  }
  return schema.parse(row);
};

const byId = ({ id, journalEntryId }: FileKey) =>
  and(eq(files.id, id), eq(files.journalEntryId, journalEntryId));

const requireFile = (row: unknown): JournalFile => {
  if (row === undefined) {
    throw new JournalFileNotFoundError("File not found");
  }
  return schema.parse(row);
};

export const getJournalFile = async ({ tx, ...key }: FileArgs): Promise<JournalFile> => {
  const [row] = await tx.select().from(files).where(byId(key));
  return requireFile(row);
};

export const deleteJournalFile = async ({ tx, ...key }: FileArgs): Promise<JournalFile> => {
  const [row] = await tx.delete(files).where(byId(key)).returning();
  return requireFile(row);
};

// A file is removed on purpose, never along with its journal entry.
export const assertJournalEntryWithoutFiles = async ({
  tx,
  journalEntryId,
}: {
  tx: Tx;
  journalEntryId: JournalFile["journalEntryId"];
}): Promise<void> => {
  const [file] = await tx
    .select({ id: files.id })
    .from(files)
    .where(eq(files.journalEntryId, journalEntryId))
    .limit(1);

  if (file !== undefined) {
    throw new JournalEntryWithFilesError(
      "This journal entry has files: remove them before deleting it",
    );
  }
};

// A connection lost during COMMIT leaves the outcome unknown. The cleanup transaction
// waits on this lock, then takes a fresh snapshot to check whether the insert committed.
const uploadLock = (id: JournalFile["id"]) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`;

export const prepareJournalFileUpload = async ({ tx, id }: { tx: Tx; id: JournalFile["id"] }) => {
  await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
  await tx.execute(uploadLock(id));
};

type FileDb = DbUserContextArgs["db"];
type Removal = Pick<JournalFile, "id" | "organizationId" | "journalEntryId" | "contentType">;

export const queueUncommittedFile = ({ db, file }: { db: FileDb; file: Removal }) =>
  db.transaction(async (tx) => {
    await tx.execute(uploadLock(file.id));
    await tx.execute(sql`
      INSERT INTO system.journal_file_removals (id, organization_id, journal_entry_id, content_type)
      SELECT ${file.id}, ${file.organizationId}, ${file.journalEntryId}, ${file.contentType}
      WHERE NOT EXISTS (SELECT 1 FROM ledger.journal_entry_files WHERE id = ${file.id})
      ON CONFLICT DO NOTHING
    `);
  });

// Rotate the selected batch so failed removals cannot starve later requests.
// A duplicate cleanup after an interrupted run is harmless on both storage providers.
export const takeJournalFileRemovals = ({ db, id }: { db: FileDb; id?: JournalFile["id"] }) =>
  db.execute<Removal>(sql`
    UPDATE system.journal_file_removals SET queued_at = now()
    WHERE id IN (
      SELECT id FROM system.journal_file_removals
      ${id === undefined ? sql`` : sql`WHERE id = ${id}`}
      ORDER BY queued_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
    )
    RETURNING id, organization_id AS "organizationId", journal_entry_id AS "journalEntryId", content_type AS "contentType"
  `);

export const finishJournalFileRemoval = ({ db, id }: { db: FileDb; id: JournalFile["id"] }) =>
  db.execute(sql`DELETE FROM system.journal_file_removals WHERE id = ${id}`);
