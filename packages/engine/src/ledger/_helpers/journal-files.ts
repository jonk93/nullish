import { type Tx, selectMany } from "@usenullish/nullish-db";
import { DbSchema } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { and, asc, eq, inArray } from "drizzle-orm";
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
