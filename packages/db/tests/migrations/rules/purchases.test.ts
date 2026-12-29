import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { envDbUrl } from "@usenullish/nullish-env";
import { assertNonNullish } from "@usenullish/nullish-common";
import { AccountType, DbSchema, PurchaseStatus } from "@usenullish/nullish-schema/db";
import {
  causeMessage,
  createBankMovement,
  createBankRelation,
  createBankStatement,
  createOrganization,
  createPeriod,
  journalEntries,
  leafAccountId,
  postings,
  resetDb,
  seedUsers,
} from "../_test-utils";

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });
const { PurchasesSchema: purchases, PurchaseSettlementsSchema: settlements } =
  DbSchema.Billing.Purchases;

const DAY = new Date("2026-01-15");

describe("purchases", () => {
  let organizationId: string;
  let expenseAccountId: string;
  let clearingAccountId: string;
  let bankAccountId: string;

  // An entry which debits the expense and credits the clearing account, and its purchase.
  const book = async (
    amount: bigint,
    values: Partial<typeof purchases.$inferInsert> = {},
  ): Promise<{ id: string; journalEntryId: string }> =>
    db.transaction(async (tx) => {
      const [entry] = await tx
        .insert(journalEntries)
        .values({ organizationId, validOn: DAY })
        .returning();
      assertNonNullish(entry);

      const posting = {
        organizationId,
        journalEntryId: entry.id,
        currency: "CHF",
        description: "Restaurant",
      };
      await tx.insert(postings).values([
        { ...posting, accountId: expenseAccountId, debit: 9000n },
        { ...posting, accountId: clearingAccountId, credit: 9000n },
      ]);

      const [row] = await tx
        .insert(purchases)
        .values({
          organizationId,
          supplier: "Restaurant",
          issuedOn: DAY,
          amount,
          currency: "CHF",
          expenseAccountId,
          clearingAccountId,
          journalEntryId: entry.id,
          ...values,
        })
        .returning();
      assertNonNullish(row);

      return row;
    });

  const movement = async (): Promise<string> => {
    const bankRelationId = await createBankRelation(db, organizationId, {
      accountId: bankAccountId,
      iban: undefined,
    });
    const statementId = await createBankStatement(db, organizationId, bankRelationId);
    return createBankMovement(db, {
      organizationId,
      bankRelationId,
      statementId,
      amount: -9000n,
    });
  };

  const message = (promise: Promise<unknown>): Promise<string> =>
    promise.then(
      () => "",
      (error: unknown) => causeMessage(error),
    );

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    organizationId = await createOrganization(db);
    await createPeriod(db, organizationId, { startOn: new Date("2026-01-01") });
    expenseAccountId = await leafAccountId(db, organizationId, AccountType.EXPENSE);
    clearingAccountId = await leafAccountId(db, organizationId, AccountType.LIABILITY);
    bankAccountId = await leafAccountId(db, organizationId, AccountType.ASSET);
  });

  test("a purchase says what its journal entry books", async () => {
    expect(await message(book(9000n))).toBe("");
    expect(await message(book(8000n))).toContain("credits its clearing account with its amount");
    expect(await message(book(9000n, { issuedOn: new Date("2026-01-16") }))).toContain(
      "dated on the day of the purchase",
    );
    expect(await message(book(9000n, { organizationId: await createOrganization(db) }))).not.toBe(
      "",
    );
  });

  test("neither changes without the other", async () => {
    const { id, journalEntryId } = await book(9000n);

    expect(
      await message(
        db.update(purchases).set({ amount: 9500n }).where(eq(purchases.id, id)).execute(),
      ),
    ).toContain("correct the purchase instead");
    expect(
      await message(
        db
          .update(journalEntries)
          .set({ validOn: new Date("2026-01-20") })
          .where(eq(journalEntries.id, journalEntryId))
          .execute(),
      ),
    ).toContain("correct the purchase instead");
    expect(
      await message(
        db.transaction(async (tx) => {
          await tx
            .update(postings)
            .set({
              debit: sql`CASE WHEN debit > 0 THEN 9500 ELSE 0 END`,
              credit: sql`CASE WHEN credit > 0 THEN 9500 ELSE 0 END`,
            })
            .where(eq(postings.journalEntryId, journalEntryId));
        }),
      ),
    ).toContain("correct the purchase instead");

    // Both in one transaction: the correction of a purchase.
    expect(
      await message(
        db.transaction(async (tx) => {
          await tx.update(purchases).set({ amount: 9500n }).where(eq(purchases.id, id));
          await tx
            .update(postings)
            .set({
              debit: sql`CASE WHEN debit > 0 THEN 9500 ELSE 0 END`,
              credit: sql`CASE WHEN credit > 0 THEN 9500 ELSE 0 END`,
            })
            .where(eq(postings.journalEntryId, journalEntryId));
        }),
      ),
    ).toBe("");

    const [row] = await db.select().from(purchases).where(eq(purchases.id, id));
    expect(row).toMatchObject({ amount: 9500n, version: 2 });
  });

  test("its organization and its journal entry never change", async () => {
    const { id } = await book(9000n);
    const other = await book(9000n);

    expect(
      await message(
        db
          .update(purchases)
          .set({ journalEntryId: other.journalEntryId })
          .where(eq(purchases.id, id))
          .execute(),
      ),
    ).not.toBe("");
  });

  test("a settlement is final, in its organization, and never pays more than the purchase", async () => {
    const { id: purchaseId } = await book(9000n);
    const movementId = await movement();
    const settlement = { organizationId, purchaseId, movementId };

    expect(
      await message(
        db
          .insert(settlements)
          .values({
            ...settlement,
            organizationId: await createOrganization(db),
            amount: 1n,
          })
          .execute(),
      ),
    ).toContain("same organization");
    expect(
      await message(
        db
          .insert(settlements)
          .values({ ...settlement, amount: 9001n })
          .execute(),
      ),
    ).toContain("cannot pay more than the amount");
    // Paid in full, the purchase is settled in the same transaction, and only then.
    expect(
      await message(
        db
          .insert(settlements)
          .values({ ...settlement, amount: 9000n })
          .execute(),
      ),
    ).toContain("is settled when movements have paid its whole amount");
    expect(
      await message(
        db
          .update(purchases)
          .set({ status: PurchaseStatus.SETTLED })
          .where(eq(purchases.id, purchaseId))
          .execute(),
      ),
    ).toContain("is settled when movements have paid its whole amount");

    const [row] = await db.transaction(async (tx) => {
      await tx
        .update(purchases)
        .set({ status: PurchaseStatus.SETTLED })
        .where(eq(purchases.id, purchaseId));
      return tx
        .insert(settlements)
        .values({ ...settlement, amount: 9000n })
        .returning();
    });
    assertNonNullish(row);

    expect(
      await message(
        db.update(settlements).set({ amount: 1n }).where(eq(settlements.id, row.id)).execute(),
      ),
    ).toContain("cannot be edited");
    expect(
      await message(db.delete(settlements).where(eq(settlements.id, row.id)).execute()),
    ).toContain("cannot be removed");

    const logs = await db.execute<{ table_name: string; operation: string }>(
      sql`SELECT table_name, operation FROM audit.logs WHERE record_id IN (${row.id}, ${purchaseId}) ORDER BY logged_at`,
    );
    expect(logs.map(({ table_name, operation }) => `${table_name} ${operation}`)).toEqual([
      "purchases insert",
      "purchases update",
      "purchase_settlements insert",
    ]);
  });

  test("a void purchase names the entry which reverses it", async () => {
    const { id } = await book(9000n);

    expect(
      await message(
        db
          .update(purchases)
          .set({ status: PurchaseStatus.VOID })
          .where(eq(purchases.id, id))
          .execute(),
      ),
    ).toContain("purchases_void");
  });

  test("goes with its organization, settlements included", async () => {
    const { id: purchaseId } = await book(9000n);
    const movementId = await movement();
    await db.transaction(async (tx) => {
      await tx
        .update(purchases)
        .set({ status: PurchaseStatus.SETTLED })
        .where(eq(purchases.id, purchaseId));
      await tx
        .insert(settlements)
        .values({ organizationId, purchaseId, movementId, amount: 9000n });
    });

    const organizations = DbSchema.Core.Organizations.OrganizationsSchema;
    await db
      .update(organizations)
      .set({ deletedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) })
      .where(eq(organizations.id, organizationId));

    expect(
      await message(db.delete(organizations).where(eq(organizations.id, organizationId)).execute()),
    ).toBe("");
    expect(await db.select().from(purchases).where(eq(purchases.id, purchaseId))).toEqual([]);
  });
});
