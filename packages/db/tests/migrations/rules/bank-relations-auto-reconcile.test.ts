import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { AccountType } from "@usenullish/nullish-schema/db";
import { envDbUrl } from "@usenullish/nullish-env";
import {
  bankRelations,
  causeMessage,
  createBankRelation,
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
} from "../_test-utils";
import { TEST_OTHER_USER_ID, TEST_USER_ID } from "../../../../engine/tests/_test-utils";

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

describe("compute_bank_relation_auto_reconcile_by", () => {
  let organizationId: string;
  let id: string;

  const update = async ({
    values,
    userId,
  }: {
    values: Partial<typeof bankRelations.$inferInsert>;
    userId: string;
  }) =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT auth.set_current_user_id(${userId})`);
      const [row] = await tx
        .update(bankRelations)
        .set(values)
        .where(eq(bankRelations.id, id))
        .returning();
      return row;
    });

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await resetDb(db);
    await client.close();
  });

  beforeEach(async () => {
    organizationId = await createOrganization(db);
    const [row] = await db
      .insert(bankRelations)
      .values({
        organizationId,
        name: "Wallet",
        currency: "ZCHF",
        walletAddress: "0x963ec454423cd543db08bc38fc7b3036b425b301",
        walletChainId: 1,
        accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
      })
      .returning();
    assertNonNullish(row);
    id = row.id;
  });

  test("is off and without user by default", async () => {
    const [row] = await db.select().from(bankRelations).where(eq(bankRelations.id, id));

    expect(row).toMatchObject({ autoReconcile: false, autoReconcileBy: null });
  });

  test("records the user who enables it, whatever the caller sets", async () => {
    const row = await update({
      values: { autoReconcile: true, autoReconcileBy: TEST_OTHER_USER_ID },
      userId: TEST_USER_ID,
    });

    expect(row?.autoReconcileBy).toBe(TEST_USER_ID);
  });

  test("keeps that user when another one saves the bank relation", async () => {
    await update({ values: { autoReconcile: true }, userId: TEST_USER_ID });
    const row = await update({
      values: { autoReconcile: true, name: "Main wallet" },
      userId: TEST_OTHER_USER_ID,
    });

    expect(row?.autoReconcileBy).toBe(TEST_USER_ID);
  });

  test("forgets the user when it is disabled", async () => {
    await update({ values: { autoReconcile: true }, userId: TEST_USER_ID });
    const row = await update({ values: { autoReconcile: false }, userId: TEST_USER_ID });

    expect(row?.autoReconcileBy).toBeNull();
  });

  test("is refused for a bank account", async () => {
    id = await createBankRelation(db, organizationId, {
      accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
    });

    const error = await update({ values: { autoReconcile: true }, userId: TEST_USER_ID }).catch(
      (e: unknown) => e,
    );

    expect(causeMessage(error)).toContain("bank_relations_auto_reconcile_requires_wallet");
  });
});
