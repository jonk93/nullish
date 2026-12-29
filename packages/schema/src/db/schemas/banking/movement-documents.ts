import * as pg from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { BankingSchema } from "./_schema";
import { primaryKey } from "../_common";
import { auditFields } from "../_audit";
import { organizationPolicies } from "../_policies";
import { organizationIdReference } from "../core/organizations";
import { checkHashFormat, hash } from "../_hash";
import { movementIdReference } from "./movements";
import { MOVEMENT_DOCUMENT_MAX_SIZE } from "../../constants/movement-documents";

// The receipts (invoice of the supplier, till receipt…) which justify a movement. The file itself
// is kept by the storage of the instance, under a key derived from the ids of the row.
export const MovementDocumentsSchema = BankingSchema.table(
  "movement_documents",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    movementId: movementIdReference(),
    // The name the file had when it was added, shown to the user and used when it is downloaded.
    fileName: pg.text().notNull(),
    contentType: pg.text().notNull(),
    // In bytes.
    size: pg.integer().notNull(),
    // The SHA-256 of the file: the same file is not added twice to a movement, and a download can
    // be verified against it.
    sha256: hash().notNull(),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({
      organizationId: table.organizationId,
      tableName: "movement_documents",
    }),
    pg.uniqueIndex("movement_documents_movement_sha256_uidx").on(table.movementId, table.sha256),
    pg.check(
      "movement_documents_size",
      sql`${table.size} > 0 AND ${table.size} <= ${sql.raw(`${MOVEMENT_DOCUMENT_MAX_SIZE}`)}`,
    ),
    pg.check("movement_documents_file_name", sql`length(${table.fileName}) BETWEEN 1 AND 255`),
    checkHashFormat({ name: "movement_documents_sha256_format", column: table.sha256 }),
  ],
);
