import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import { AccountType, DbSchema, SAVINGS_V2 } from "@usenullish/nullish-schema/db";
import { FsStorageProvider } from "@usenullish/nullish-storage/fs";
import { PurchasesService } from "../../../src/billing/services/purchases/purchase";
import { ReconcileMovementService } from "../../../src/banking/services/movement.reconcile";
import {
  TEST_USER_ID,
  createBankRelation,
  createBankStatement,
  createOrganization,
  leafAccountId,
  randomDedupeHash,
  resetDb,
  seedUsers,
} from "../../_test-utils";

const client = new SQL(envDbUrl());
const db = drizzle({ client });
const movements = DbSchema.Banking.Movements.MovementsSchema;
const date = new Date("2026-01-10");
const userId = TEST_USER_ID;

describe("matching purchases to outgoing payments", () => {
  let organizationId: string;
  let bankRelationId: string;
  let statementId: string;
  let expenseAccountId: string;
  let service: PurchasesService;

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await resetDb(db);
    await client.close();
  });

  beforeEach(async () => {
    organizationId = await createOrganization(db, userId);
    await db.insert(DbSchema.Ledger.Periods.PeriodsSchema).values({
      organizationId,
      startOn: new Date("2026-01-01"),
      endOn: new Date("2026-12-31"),
    });
    bankRelationId = await createBankRelation(db, organizationId);
    statementId = await createBankStatement(db, { organizationId, bankRelationId });
    expenseAccountId = await leafAccountId(db, organizationId, AccountType.EXPENSE);
    service = PurchasesService.create({
      db,
      userId,
      organizationId,
      storage: FsStorageProvider.create(),
    });
  });

  const enter = async (values: Partial<Parameters<PurchasesService["create"]>[0]> = {}) => {
    const result = await service.create({
      paid: false,
      supplier: "Restaurant",
      issuedOn: date,
      amount: 5000n,
      currency: "CHF",
      expenseAccountId,
      ...values,
    });
    if (result.status === "error") throw result.err;
    return result.result.purchase.id;
  };

  const payment = (values: Partial<typeof movements.$inferInsert> = {}) => ({
    organizationId,
    bankRelationId,
    statementId,
    dedupeHash: randomDedupeHash(),
    bookedOn: date,
    currency: "CHF",
    amount: -5000n,
    ...values,
  });

  const pay = (movementId: string, purchaseId: string) =>
    ReconcileMovementService.create({ db, userId, movementId }).reconcile({
      type: "purchases",
      purchases: [{ purchaseId }],
    });

  test("two movements competing for one purchase are ambiguous from either direction", async () => {
    const purchaseId = await enter();
    const rows = await db.insert(movements).values([payment(), payment()]).returning();

    for (const { id } of rows) {
      expect(await service.matchPurchases({ movementId: id })).toMatchObject({
        result: [{ purchase: { id: purchaseId }, certain: false }],
      });
    }
    expect(await service.matchMovements({ purchaseId })).toMatchObject({
      result: [{ certain: false }, { certain: false }],
    });
  });

  test("two purchases competing for a payment remain ambiguous in reverse lookup", async () => {
    const first = await enter();
    const second = await enter({ supplier: "Train" });
    const [movement] = await db.insert(movements).values(payment()).returning();
    assertNonNullish(movement);
    expect(await service.matchPurchases({ movementId: movement.id })).toMatchObject({
      result: [{ certain: false }, { certain: false }],
    });
    for (const purchaseId of [first, second]) {
      expect(await service.matchMovements({ purchaseId })).toMatchObject({
        result: [{ certain: false }],
      });
    }
  });

  test("a matching payment reference outranks a conflicting one with the exact amount", async () => {
    const intended = await enter({ amount: 6500n, paymentReference: "RF18 8555 5555" });
    const other = await enter({ supplier: "Bike shop", paymentReference: "RF19 7555 5555" });
    const [movement] = await db
      .insert(movements)
      .values(payment({ creditorReference: "RF1885555555", counterpartyName: "Bike shop" }))
      .returning();
    assertNonNullish(movement);
    expect(await service.matchPurchases({ movementId: movement.id })).toMatchObject({
      result: [
        { purchase: { id: intended }, reasons: ["reference", "date"], certain: false },
        { purchase: { id: other }, certain: false },
      ],
    });
    expect(await service.matchMovements({ purchaseId: other })).toMatchObject({
      result: [{ certain: false }],
    });
  });

  test("neither free text nor an exact reference with a different amount is sufficient for certainty", async () => {
    const purchaseId = await enter({ paymentReference: "RF18 8555 5555" });
    const [movement] = await db
      .insert(movements)
      .values(payment({ communication: "Payment RF1885555555, thanks" }))
      .returning();
    assertNonNullish(movement);
    expect(await service.matchPurchases({ movementId: movement.id })).toMatchObject({
      result: [
        { purchase: { id: purchaseId }, reasons: ["reference", "amount", "date"], certain: false },
      ],
    });
    const [exact] = await db
      .insert(movements)
      .values(payment({ creditorReference: "RF1885555555", amount: -1000n }))
      .returning();
    assertNonNullish(exact);
    expect(await service.matchPurchases({ movementId: exact.id })).toMatchObject({
      result: [{ purchase: { id: purchaseId }, reasons: ["reference", "date"], certain: false }],
    });
  });

  test("a prefix of a structured reference cannot establish a match", async () => {
    const purchaseId = await enter({ paymentReference: "RF18 8555 5555" });
    const [movement] = await db
      .insert(movements)
      .values(payment({ creditorReference: "RF188555555500" }))
      .returning();
    assertNonNullish(movement);
    expect(await service.matchPurchases({ movementId: movement.id })).toMatchObject({
      result: [{ purchase: { id: purchaseId }, certain: false, reasons: ["amount", "date"] }],
    });
    expect(await service.matchMovements({ purchaseId })).toMatchObject({
      result: [{ certain: false, reasons: ["amount", "date"] }],
    });
  });

  test("an older payment survives 500 later outflows and retains its booking date after settlement", async () => {
    const purchaseId = await enter();
    const [movement] = await db.insert(movements).values(payment()).returning();
    assertNonNullish(movement);
    await db
      .insert(movements)
      .values(
        Array.from({ length: 500 }, () =>
          payment({ amount: -3000n, bookedOn: new Date("2026-01-15") }),
        ),
      );
    expect(await service.matchMovements({ purchaseId })).toMatchObject({
      result: [{ movement: { id: movement.id }, certain: true }],
    });
    expect((await pay(movement.id, purchaseId)).status).toBe("success");
    expect(await service.get({ purchaseId })).toMatchObject({
      result: { settlements: [{ bookedOn: date, bankRelationId, movementId: movement.id }] },
    });
  });

  test("a movement booked long before the document is not proposed", async () => {
    const purchaseId = await enter();
    await db.insert(movements).values(payment({ bookedOn: new Date("2025-06-01") }));
    expect(await service.matchMovements({ purchaseId })).toMatchObject({ result: [] });
  });

  test("pages by issue date and searches literal supplier, description and reference text", async () => {
    const first = await enter({
      supplier: "100% Coffee",
      description: "Tea_time",
      paymentReference: "RF100000",
    });
    const second = await enter({ issuedOn: new Date("2026-01-11"), description: "Tea time" });
    expect(await service.list({ limit: 1 })).toMatchObject({
      result: [{ purchase: { id: second } }],
    });
    expect(await service.list({ limit: 1, offset: 1 })).toMatchObject({
      result: [{ purchase: { id: first } }],
    });
    for (const search of ["%", "Tea_", "rf100000"]) {
      expect(await service.list({ search })).toMatchObject({
        result: [{ purchase: { id: first } }],
      });
    }
  });

  test("savings withdrawals and transfers to own accounts cannot be suggested or settled", async () => {
    const own = "0x" + "a".repeat(40);
    const accountId = await leafAccountId(db, organizationId, AccountType.ASSET);
    const [wallet, other, savings] = await db
      .insert(DbSchema.Core.Bank.BankRelationsSchema)
      .values(
        [
          { walletAddress: own },
          { walletAddress: "0x" + "b".repeat(40) },
          { walletAddress: own, walletSavings: true },
        ].map((values) => ({
          organizationId,
          accountId,
          name: "Wallet",
          currency: "ZCHF",
          walletChainId: 1,
          ...values,
        })),
      )
      .returning();
    assertNonNullish(wallet);
    assertNonNullish(other);
    assertNonNullish(savings);
    const amount = 50n * 10n ** 18n;
    const purchaseId = await enter({ currency: "ZCHF", amount, exchangeRate: 1 });
    for (const { source, recipient } of [
      { source: wallet, recipient: other.walletAddress },
      { source: wallet, recipient: SAVINGS_V2 },
      { source: savings, recipient: SAVINGS_V2 },
    ]) {
      const [movement] = await db
        .insert(movements)
        .values(
          payment({
            currency: "ZCHF",
            amount: -amount,
            bankRelationId: source.id,
            statementId: await createBankStatement(db, {
              organizationId,
              bankRelationId: source.id,
            }),
            walletEvent: source.walletSavings ? "Withdrawn" : "transfer",
            counterpartyName: recipient,
          }),
        )
        .returning();
      assertNonNullish(movement);
      expect(await service.matchPurchases({ movementId: movement.id })).toMatchObject({
        result: [],
      });
      expect(await pay(movement.id, purchaseId)).toMatchObject({
        status: "error",
        err: { message: expect.stringContaining("supplier") },
      });
    }
    expect(await service.matchMovements({ purchaseId })).toMatchObject({ result: [] });
  });
});
