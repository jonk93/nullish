import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import { AccountType, BankMovementStatus, DbSchema } from "@usenullish/nullish-schema/db";
import { DbCollectionBankRelationSummaries } from "../../../src/banking/composites/bank-relation-summaries";
import { ImportCardTransactionsService } from "../../../src/banking/services/card.import";
import {
  TEST_USER_ID,
  createBankRelation,
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
} from "../../_test-utils";

const bankRelations = DbSchema.Core.Bank.BankRelationsSchema;
const statements = DbSchema.Banking.Statements.StatementsSchema;
const movements = DbSchema.Banking.Movements.MovementsSchema;

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

const day = (date: string): Date => new Date(`${date}T00:00:00Z`);

describe("banking/services/card.import", () => {
  let organizationId: string;
  let cardId: string;

  const service = (bankRelationId = cardId) =>
    ImportCardTransactionsService.create({ db, userId: TEST_USER_ID, bankRelationId });

  const listMovements = () =>
    db
      .select()
      .from(movements)
      .where(eq(movements.bankRelationId, cardId))
      .orderBy(asc(movements.bookedOn), asc(movements.amount));

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await resetDb(db);
    await client.close();
  });

  beforeEach(async () => {
    organizationId = await createOrganization(db, TEST_USER_ID);

    const [card] = await db
      .insert(bankRelations)
      .values({
        organizationId,
        name: "UBS Visa",
        cardLast4: "1234",
        currency: "CHF",
        accountId: await leafAccountId(db, organizationId, AccountType.LIABILITY),
      })
      .returning();
    assertNonNullish(card);
    cardId = card.id;
  });

  test("imports the transactions of a CSV file as movements of one statement", async () => {
    const result = await service().import({
      source: {
        type: "csv",
        content: [
          "Date;Description;Amount;Currency;Original amount;Original currency;ID",
          "03.11.2026;Hotel Berlin;-114.00;CHF;120.00;EUR;tx-1",
          "04.11.2026;SBB;-58.40;CHF;;;tx-2",
          "10.11.2026;Payment;150.00;CHF;;;tx-3",
        ].join("\n"),
      },
    });

    expect(result).toEqual({
      status: "success",
      result: {
        preset: "generic",
        dryRun: false,
        transactions: { inserted: 3, existing: 0, skipped: 0 },
        period: { startOn: day("2026-11-03"), endOn: day("2026-11-10") },
        total: -2240n,
        closingBalance: -2240n,
      },
    });

    const [statement] = await db
      .select()
      .from(statements)
      .where(eq(statements.bankRelationId, cardId));
    expect(statement).toMatchObject({
      startOn: day("2026-11-03"),
      endOn: day("2026-11-10"),
      openingBalance: 0n,
      closingBalance: -2240n,
      currency: "CHF",
    });

    expect(await listMovements()).toMatchObject([
      {
        bookedOn: day("2026-11-03"),
        amount: -11400n,
        counterpartyName: "Hotel Berlin",
        bankReference: "tx-1",
        foreignAmount: 12000n,
        foreignCurrency: "EUR",
        status: BankMovementStatus.UNRECONCILED,
      },
      { bookedOn: day("2026-11-04"), amount: -5840n, foreignAmount: null },
      { bookedOn: day("2026-11-10"), amount: 15000n },
    ]);
  });

  test("imports transactions read by the caller and continues from what the card owes", async () => {
    await service().import({
      source: {
        type: "transactions",
        transactions: [{ bookedOn: day("2026-11-03"), amount: "-10.00", description: "A" }],
      },
    });

    const result = await service().import({
      source: {
        type: "transactions",
        transactions: [
          { bookedOn: day("2026-10-01"), amount: "-5.50", description: "B", feesAmount: "0.10" },
        ],
      },
    });

    expect(result).toMatchObject({
      status: "success",
      result: { transactions: { inserted: 1, existing: 0 }, total: -550n, closingBalance: -1550n },
    });

    const [first] = await listMovements();
    expect(first).toMatchObject({ bankFeesAmount: 10n, bankFeesCurrency: "CHF" });

    const summaries = await DbCollectionBankRelationSummaries.create({
      db,
      userId: TEST_USER_ID,
      foreignKeyId: organizationId,
    }).list({
      pagination: { limit: 10, offset: 0 },
      sort: { field: "createdAt", direction: "asc" },
      count: { mode: "exact" },
    });

    expect(summaries).toMatchObject({
      status: "success",
      result: {
        data: [{ balance: { amount: -1550n, on: day("2026-11-03") } }],
        pagination: { total: 1 },
      },
    });
  });

  test("leaves out the transactions already imported, but keeps two identical ones apart", async () => {
    const coffee = { bookedOn: day("2026-11-03"), amount: "-4.50", description: "Coffee" };
    const source = { type: "transactions" as const, transactions: [coffee, coffee] };

    await service().import({ source });
    const again = await service().import({
      source: { ...source, transactions: [coffee, coffee, { ...coffee, description: "Tea" }] },
    });

    expect(again).toMatchObject({
      status: "success",
      result: { transactions: { inserted: 1, existing: 2 }, closingBalance: -1350n },
    });
    expect(await listMovements()).toHaveLength(3);
  });

  test("deduplicates issuer IDs across rows, relabelled exports and structured imports", async () => {
    const source = {
      type: "csv" as const,
      content: [
        "Date;Description;Amount;Transaction ID",
        "01.02.2026;Shop;-5;id-1",
        "01.02.2026;Shop;-5;id-1",
        "01.02.2026;Shop;-5;id-2",
      ].join("\n"),
    };
    const result = await service().import({ source });
    expect(result).toMatchObject({
      status: "success",
      result: { transactions: { inserted: 2, existing: 1 }, total: -1000n },
    });
    const again = await service().import({
      source: {
        type: "transactions",
        transactions: [
          {
            bookedOn: day("2026-02-01"),
            description: "Updated label",
            amount: "-5.00",
            reference: "id-1",
          },
        ],
      },
    });
    expect(again).toMatchObject({
      status: "success",
      result: { transactions: { inserted: 0, existing: 1 }, closingBalance: -1000n },
    });
    expect(await listMovements()).toHaveLength(2);
  });

  test("does not treat a free-text reference as a transaction ID", async () => {
    const content = "Date;Description;Amount;Reference\n" + "01.02.2026;Shop;-5;Coffee\n".repeat(2);
    const result = await service().import({ source: { type: "csv", content } });
    expect(result).toMatchObject({ status: "success", result: { transactions: { inserted: 2 } } });
  });

  test("serializes concurrent imports of the same card without double-counting", async () => {
    const source = {
      type: "csv",
      content: "Date;Description;Amount;ID\n01.02.2026;Coffee;-4.50;txn",
    } as const;
    const results = await Promise.all([service().import({ source }), service().import({ source })]);
    expect(
      results
        .map((result) => {
          if (result.status === "error") throw result.err;
          expect(result.result.closingBalance).toBe(-450n);
          return result.result.transactions.inserted;
        })
        .toSorted(),
    ).toEqual([0, 1]);
    expect(await listMovements()).toHaveLength(1);
  });

  test("imports nothing with a dry run", async () => {
    const result = await service().import({
      dryRun: true,
      source: {
        type: "transactions",
        transactions: [{ bookedOn: day("2026-11-03"), amount: "-4.50", description: "Coffee" }],
      },
    });

    expect(result).toMatchObject({
      status: "success",
      result: { dryRun: true, transactions: { inserted: 1 }, closingBalance: -450n },
    });
    expect(await listMovements()).toHaveLength(0);
  });

  test("leaves out an amount in a currency the instance does not know", async () => {
    await service().import({
      source: {
        type: "transactions",
        transactions: [
          {
            bookedOn: day("2026-11-03"),
            amount: "-4.50",
            description: "Coffee",
            foreignAmount: "5.00",
            foreignCurrency: "XXX",
          },
        ],
      },
    });

    expect(await listMovements()).toMatchObject([{ foreignAmount: null, foreignCurrency: null }]);
  });

  describe("errors", () => {
    test.each([
      ["01.02.2026;Shop;-4.505;1234;id-2", "is not an amount in CHF"],
      ["01.02.2026;Shop;-4.50;****5678;id-2", "different card"],
      ["01.02.2026;Shop;-4.50;1234;id-1", "conflicting dates or amounts"],
    ])("rejects the whole import when a later row is invalid: %s", async (row, reason) => {
      const content = [
        "Date;Description;Amount;Card number;ID",
        "01.02.2026;Shop;-5;1234;id-1",
        row,
      ].join("\n");
      const result = await service().import({ source: { type: "csv", content } });
      expect(result).toMatchObject({
        status: "error",
        err: { message: expect.stringContaining(reason) },
      });
      expect(await listMovements()).toHaveLength(0);
    });

    test("refuses a file in another currency than the card", async () => {
      const result = await service().import({
        source: {
          type: "csv",
          content: "Date;Description;Amount;Currency\n03.11.2026;Hotel;-114.00;EUR",
        },
      });

      expect(result.status).toBe("error");
      expect(result).toMatchObject({ err: { message: expect.stringContaining("is in EUR") } });
      expect(await listMovements()).toHaveLength(0);
    });

    test("refuses an amount with more decimals than the currency", async () => {
      const result = await service().import({
        source: {
          type: "transactions",
          transactions: [{ bookedOn: day("2026-11-03"), amount: "-4.505", description: "Coffee" }],
        },
      });

      expect(result).toMatchObject({
        status: "error",
        err: { message: expect.stringContaining("is not an amount in CHF") },
      });
    });

    test("refuses an account which is not a card", async () => {
      const bankId = await createBankRelation(db, organizationId);

      const result = await service(bankId).import({
        source: {
          type: "transactions",
          transactions: [{ bookedOn: day("2026-11-03"), amount: "-4.50", description: "Coffee" }],
        },
      });

      expect(result).toMatchObject({
        status: "error",
        err: { message: "Only a credit card can import card transactions" },
      });
    });
  });
});
