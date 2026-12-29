import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { envDbUrl } from "@usenullish/nullish-env";
import { assertNonNullish } from "@usenullish/nullish-common";
import { AccountType, DbSchema } from "@usenullish/nullish-schema/db";
import {
  causeMessage,
  createBankMovement,
  createBankRelation,
  createBankStatement,
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
} from "../_test-utils";

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });
const documents = DbSchema.Banking.MovementDocuments.MovementDocumentsSchema;

describe("movement documents", () => {
  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await client.close();
  });

  test("keeps a receipt with its movement's organization and audits its lifecycle", async () => {
    const organizationId = await createOrganization(db);
    const bankRelationId = await createBankRelation(db, organizationId, {
      accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
    });
    const statementId = await createBankStatement(db, organizationId, bankRelationId);
    const movementId = await createBankMovement(db, {
      organizationId,
      bankRelationId,
      statementId,
    });
    const receipt = {
      movementId,
      fileName: "receipt.pdf",
      contentType: "application/pdf",
      size: 100,
      sha256: "a".repeat(64),
    };

    const mismatch = await db
      .insert(documents)
      .values({ ...receipt, organizationId: await createOrganization(db) })
      .catch((error: unknown) => error);
    expect(causeMessage(mismatch)).toContain("same organization");

    const [row] = await db
      .insert(documents)
      .values({ ...receipt, organizationId })
      .returning();
    assertNonNullish(row);
    const edit = await db
      .update(documents)
      .set({ size: 500 })
      .where(eq(documents.id, row.id))
      .catch((error: unknown) => error);
    expect(causeMessage(edit)).toContain("cannot be edited");
    await db.delete(documents).where(eq(documents.id, row.id));

    const logs = await db.execute<{ operation: string }>(
      sql`SELECT operation FROM audit.logs WHERE record_id = ${row.id} ORDER BY logged_at`,
    );
    expect(logs.map(({ operation }) => operation)).toEqual(["insert", "delete"]);
  });
});
