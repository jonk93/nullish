import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { envDbUrl } from "@usenullish/nullish-env";
import { assertNonNullish } from "@usenullish/nullish-common";
import { DbSchema } from "@usenullish/nullish-schema/db";
import {
  causeMessage,
  createJournalEntry,
  createOrganization,
  createPeriod,
  resetDb,
  seedUsers,
} from "../_test-utils";

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });
const files = DbSchema.Ledger.JournalFiles.JournalEntryFilesSchema;

describe("journal entry files", () => {
  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await client.close();
  });

  test("keeps a file with the organization of its journal entry and audits its lifecycle", async () => {
    const organizationId = await createOrganization(db);
    await createPeriod(db, organizationId, { startOn: new Date("2026-01-01") });
    const journalEntryId = await createJournalEntry(db, organizationId, new Date("2026-01-15"));
    const file = {
      journalEntryId,
      fileName: "invoice.pdf",
      contentType: "application/pdf",
      size: 100,
      sha256: "a".repeat(64),
    };

    const mismatch = await db
      .insert(files)
      .values({ ...file, organizationId: await createOrganization(db) })
      .catch((error: unknown) => error);
    expect(causeMessage(mismatch)).toContain("same organization");

    const [row] = await db
      .insert(files)
      .values({ ...file, organizationId })
      .returning();
    assertNonNullish(row);

    const edit = await db
      .update(files)
      .set({ size: 500 })
      .where(eq(files.id, row.id))
      .catch((error: unknown) => error);
    expect(causeMessage(edit)).toContain("cannot be edited");

    const twice = await db
      .insert(files)
      .values({ ...file, organizationId, fileName: "copy.pdf" })
      .catch((error: unknown) => error);
    expect(causeMessage(twice)).toContain("journal_entry_files_entry_sha256_uidx");

    await db.delete(files).where(eq(files.id, row.id));

    const queued = await client`SELECT id FROM system.journal_file_removals WHERE id = ${row.id}`;
    expect(queued[0]?.id).toBe(row.id);
    await client`DELETE FROM system.journal_file_removals WHERE id = ${row.id}`;

    const logs = await db.execute<{ operation: string }>(
      sql`SELECT operation FROM audit.logs WHERE record_id = ${row.id} ORDER BY logged_at`,
    );
    expect(logs.map(({ operation }) => operation)).toEqual(["insert", "delete"]);
  });
});
