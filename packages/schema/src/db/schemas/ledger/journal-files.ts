import * as pg from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { LedgerSchema } from "./_schema";
import { primaryKey } from "../_common";
import { auditFields } from "../_audit";
import { organizationPolicies } from "../_policies";
import { organizationIdReference } from "../core/organizations";
import { checkHashFormat, hash } from "../_hash";
import { journalEntryIdReference } from "./journal";
import { ATTACHMENT_MAX_SIZE } from "../../constants/attachments";

// The documents which justify a journal entry: the invoice of a supplier, a till receipt, a
// contract, a credit note. The file itself is kept by the storage of the instance, under a key
// derived from its organization and its id, so that a file can follow a booking which is
// corrected.
export const JournalEntryFilesSchema = LedgerSchema.table(
  "journal_entry_files",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    journalEntryId: journalEntryIdReference(),
    // The name the file had when it was added, shown to the user and used when it is downloaded.
    fileName: pg.text().notNull(),
    contentType: pg.text().notNull(),
    // In bytes.
    size: pg.integer().notNull(),
    // The same file is not added twice to an entry, and a download can be verified against it.
    sha256: hash().notNull(),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({
      organizationId: table.organizationId,
      tableName: "journal_entry_files",
    }),
    pg.uniqueIndex("journal_entry_files_entry_sha256_uidx").on(table.journalEntryId, table.sha256),
    pg.check(
      "journal_entry_files_size",
      sql`${table.size} > 0 AND ${table.size} <= ${sql.raw(`${ATTACHMENT_MAX_SIZE}`)}`,
    ),
    pg.check("journal_entry_files_file_name", sql`length(${table.fileName}) BETWEEN 1 AND 255`),
    checkHashFormat({
      name: "journal_entry_files_sha256_format",
      column: table.sha256,
    }),
  ],
);
