import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import {
  AccountType,
  BankMovementStatus,
  DbSchema,
  PurchaseStatus,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import type { Storage as StorageTypes } from "@usenullish/nullish-schema/storage";
import { Storage } from "@usenullish/nullish-storage";
import { PurchasesService } from "../../../src/billing/services/purchases/purchase";
import { SettlePurchasesService } from "../../../src/billing/services/purchases/purchase.settle";
import {
  TEST_USER_ID,
  createBankRelation,
  createBankStatement,
  createOrganization,
  randomDedupeHash,
  resetDb,
  seedUsers,
} from "../../_test-utils";

const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
const systemAccounts = DbSchema.Ledger.SystemAccounts.SystemAccountsSchema;
const movements = DbSchema.Banking.Movements.MovementsSchema;
const periods = DbSchema.Ledger.Periods.PeriodsSchema;
const postings = DbSchema.Ledger.Journal.PostingsSchema;

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

class MemoryStorage extends Storage {
  readonly files = new Map<string, Uint8Array>();

  override async put({ key, body }: StorageTypes["Put"]["Args"]): Promise<void> {
    this.files.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
  }

  override get({ key }: StorageTypes["Get"]["Args"]): Promise<StorageTypes["Get"]["Result"]> {
    const file = this.files.get(key);
    return file === undefined
      ? Promise.reject(new Error("not found"))
      : Promise.resolve({ stream: new Blob([file]).stream() });
  }

  override remove({ key }: StorageTypes["Remove"]["Args"]): Promise<void> {
    this.files.delete(key);
    return Promise.resolve();
  }

  override delete(): Promise<void> {
    return Promise.resolve();
  }
}

const day = (date: string): Date => new Date(`${date}T00:00:00Z`);
const PDF = Buffer.from("%PDF-1.7 a receipt").toString("base64");

describe("billing/services/purchases", () => {
  let organizationId: string;
  let bankRelationId: string;
  let statementId: string;
  let expenseAccountId: string;
  let creditorAccountId: string;
  let clearingAccountId: string;
  let bankAccountId: string;
  let storage: MemoryStorage;

  const purchases = () =>
    PurchasesService.create({ db, userId: TEST_USER_ID, organizationId, storage });

  const settle = (movementId: string) =>
    SettlePurchasesService.create({ db, userId: TEST_USER_ID, movementId });

  // Two leaf accounts of a type which no system account uses yet, apart from each other.
  const leafAccounts = async (type: AccountType): Promise<string[]> => {
    const rows = await db
      .select({ id: accounts.id, parentId: accounts.parentId, type: accounts.type })
      .from(accounts)
      .where(eq(accounts.organizationId, organizationId));
    const parents = new Set(rows.map(({ parentId }) => parentId));
    return rows.filter((row) => row.type === type && !parents.has(row.id)).map(({ id }) => id);
  };

  const systemAccount = async (purpose: SystemAccountPurpose, accountId: string) => {
    await db
      .delete(systemAccounts)
      .where(
        and(eq(systemAccounts.organizationId, organizationId), eq(systemAccounts.purpose, purpose)),
      );
    await db.insert(systemAccounts).values({ organizationId, purpose, accountId });
  };

  const movement = async (values: Partial<typeof movements.$inferInsert> = {}): Promise<string> => {
    const [row] = await db
      .insert(movements)
      .values({
        organizationId,
        bankRelationId,
        statementId,
        dedupeHash: randomDedupeHash(),
        bookedOn: day("2026-11-05"),
        amount: -9000n,
        currency: "CHF",
        ...values,
      })
      .returning();
    assertNonNullish(row);
    return row.id;
  };

  const restaurant = {
    supplier: "Restaurant Kronenhalle",
    issuedOn: day("2026-11-03"),
    paid: true,
    amount: 9000n,
    currency: "CHF",
  };

  const balances = async (): Promise<Record<string, bigint>> => {
    const rows = await db
      .select({ accountId: postings.accountId, debit: postings.debit, credit: postings.credit })
      .from(postings)
      .where(eq(postings.organizationId, organizationId));

    const name: Record<string, string> = {
      [expenseAccountId]: "expense",
      [creditorAccountId]: "creditor",
      [clearingAccountId]: "clearing",
      [bankAccountId]: "bank",
    };

    return rows.reduce<Record<string, bigint>>((acc, { accountId, debit, credit }) => {
      const key = name[accountId] ?? "other";
      return { ...acc, [key]: (acc[key] ?? 0n) + debit - credit };
    }, {});
  };

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await resetDb(db);
    await client.close();
  });

  beforeEach(async () => {
    storage = new MemoryStorage();
    organizationId = await createOrganization(db, TEST_USER_ID);
    bankRelationId = await createBankRelation(db, organizationId);
    statementId = await createBankStatement(db, { organizationId, bankRelationId });

    const [bankRelation] = await db
      .select({ accountId: DbSchema.Core.Bank.BankRelationsSchema.accountId })
      .from(DbSchema.Core.Bank.BankRelationsSchema)
      .where(eq(DbSchema.Core.Bank.BankRelationsSchema.id, bankRelationId));
    assertNonNullish(bankRelation);
    bankAccountId = bankRelation.accountId;

    [expenseAccountId = ""] = await leafAccounts(AccountType.EXPENSE);

    // The creditor account of the chart, and a liability account no system account uses yet.
    const system = await db
      .select({ accountId: systemAccounts.accountId, purpose: systemAccounts.purpose })
      .from(systemAccounts)
      .where(eq(systemAccounts.organizationId, organizationId));
    creditorAccountId =
      system.find(({ purpose }) => purpose === SystemAccountPurpose.CREDITOR)?.accountId ?? "";
    clearingAccountId =
      (await leafAccounts(AccountType.LIABILITY)).find(
        (id) => !system.some(({ accountId: used }) => used === id),
      ) ?? "";

    await systemAccount(SystemAccountPurpose.EXPENSE_CLEARING, clearingAccountId);

    await db.insert(periods).values({
      organizationId,
      startOn: day("2026-01-01"),
      endOn: day("2026-12-31"),
    });
  });

  test("books an expense already paid on its day, against the expense clearing account", async () => {
    const result = await purchases().create({
      ...restaurant,
      expenseAccountId,
      file: { fileName: "bill.pdf", contentType: "application/pdf", content: PDF },
    });

    expect(result).toMatchObject({
      status: "success",
      result: {
        purchase: { status: PurchaseStatus.OPEN, clearingAccountId, paid: true },
        settled: 0n,
        remaining: 9000n,
        files: [{ fileName: "bill.pdf", size: 18 }],
      },
    });
    expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
    expect(storage.files.size).toBe(1);
  });

  test("books an invoice to pay against the creditor account", async () => {
    await purchases().create({
      supplier: "Swisscom",
      issuedOn: day("2026-11-01"),
      dueOn: day("2026-11-30"),
      amount: 12000n,
      currency: "CHF",
      expenseAccountId,
    });

    expect(await balances()).toEqual({ expense: 12000n, creditor: -12000n });
  });

  test("settles the expense with its card or bank movement, without booking it again", async () => {
    const created = await purchases().create({ ...restaurant, expenseAccountId });
    const purchaseId = created.status === "success" ? created.result.purchase.id : "";
    const movementId = await movement();

    const matches = await purchases().match({ movementId });
    expect(matches).toMatchObject({
      status: "success",
      result: [{ purchase: { id: purchaseId }, reasons: ["amount", "date"], certain: true }],
    });

    const settled = await settle(movementId).settle({ purchases: [{ purchaseId }] });
    expect(settled).toMatchObject({
      status: "success",
      result: { status: BankMovementStatus.RECONCILED },
    });

    expect(await purchases().get({ purchaseId })).toMatchObject({
      status: "success",
      result: { purchase: { status: PurchaseStatus.SETTLED }, settled: 9000n, remaining: 0n },
    });
    // The expense once, the clearing account empty, the money gone from the bank.
    expect(await balances()).toEqual({ expense: 9000n, clearing: 0n, bank: -9000n });
  });

  test("pays an invoice in two movements and two invoices with one", async () => {
    const create = async (supplier: string, amount: bigint, paymentReference?: string) => {
      const created = await purchases().create({
        supplier,
        issuedOn: day("2026-11-01"),
        dueOn: day("2026-11-30"),
        amount,
        currency: "CHF",
        expenseAccountId,
        paymentReference,
      });
      return created.status === "success" ? created.result.purchase.id : "";
    };

    const rent = await create("Landlord", 10000n);
    const first = await settle(await movement({ amount: -4000n })).settle({
      purchases: [{ purchaseId: rent, amount: 4000n }],
    });
    expect(first.status).toBe("success");
    expect(await purchases().get({ purchaseId: rent })).toMatchObject({
      result: { purchase: { status: PurchaseStatus.OPEN }, remaining: 6000n },
    });

    const phone = await create("Swisscom", 3000n, "RF18 5390 0754 7034");
    const collective = await movement({
      amount: -9000n,
      creditorReference: "RF18539007547034",
    });

    expect(await purchases().match({ movementId: collective })).toMatchObject({
      result: [{ purchase: { id: phone }, reasons: ["reference", "date"], certain: false }],
    });

    const second = await settle(collective).settle({
      purchases: [{ purchaseId: rent }, { purchaseId: phone }],
    });
    expect(second.status).toBe("success");

    expect(await purchases().list({ status: PurchaseStatus.OPEN })).toEqual({
      status: "success",
      result: [],
    });
    expect(await balances()).toEqual({ expense: 13000n, creditor: 0n, bank: -13000n });
  });

  test("voids a purchase and reverses its booking", async () => {
    const created = await purchases().create({ ...restaurant, expenseAccountId });
    const purchaseId = created.status === "success" ? created.result.purchase.id : "";

    expect(await purchases().void({ purchaseId })).toMatchObject({
      status: "success",
      result: { status: PurchaseStatus.VOID },
    });
    expect(await balances()).toEqual({ expense: 0n, clearing: 0n });
  });

  test("adds, gives back and removes a file", async () => {
    const created = await purchases().create({ ...restaurant, expenseAccountId });
    const purchaseId = created.status === "success" ? created.result.purchase.id : "";

    const attached = await purchases().attachFile({
      purchaseId,
      file: { fileName: "bill.pdf", contentType: "application/pdf", content: PDF },
    });
    const fileId = attached.status === "success" ? attached.result.id : "";
    expect([...storage.files.keys()]).toEqual([
      `receipts/${organizationId}/purchases/${purchaseId}/${fileId}.pdf`,
    ]);

    const read = await purchases().readFile({ purchaseId, fileId });
    expect(read.status === "success" && (await new Response(read.result.stream).text())).toBe(
      "%PDF-1.7 a receipt",
    );

    expect((await purchases().removeFile({ purchaseId, fileId })).status).toBe("success");
    expect(storage.files.size).toBe(0);
  });

  describe("refuses", () => {
    beforeEach(() => {
      spyOn(console, "error").mockImplementation(() => {});
    });

    const purchase = async (values: Record<string, unknown> = {}): Promise<string> => {
      const created = await purchases().create({ ...restaurant, expenseAccountId, ...values });
      return created.status === "success" ? created.result.purchase.id : "";
    };

    test("a movement which pays more than the purchase, e.g. with a tip", async () => {
      const purchaseId = await purchase();

      const result = await settle(await movement({ amount: -10000n })).settle({
        purchases: [{ purchaseId }],
      });

      expect(result).toMatchObject({
        status: "error",
        err: {
          message: expect.stringContaining("The movement pays 10000, the purchases take 9000"),
        },
      });
      expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
    });

    test("an invoice to pay and an expense already paid in one movement", async () => {
      const paid = await purchase();
      const invoice = await purchase({ paid: false, amount: 1000n });

      const result = await settle(await movement({ amount: -10000n })).settle({
        purchases: [{ purchaseId: paid }, { purchaseId: invoice }],
      });

      expect(result.status).toBe("error");
    });

    test("money which came in, a settled purchase and another currency", async () => {
      const purchaseId = await purchase();

      expect(
        (await settle(await movement({ amount: 9000n })).settle({ purchases: [{ purchaseId }] }))
          .status,
      ).toBe("error");

      expect(
        (
          await settle(await movement({ currency: "EUR" })).settle({
            purchases: [{ purchaseId }],
            exchangeRate: 0.95,
          })
        ).status,
      ).toBe("error");

      await settle(await movement()).settle({ purchases: [{ purchaseId }] });
      expect((await settle(await movement()).settle({ purchases: [{ purchaseId }] })).status).toBe(
        "error",
      );
      expect((await purchases().void({ purchaseId })).status).toBe("error");
    });

    test("a paid expense without its clearing account, with what to do", async () => {
      await db
        .delete(systemAccounts)
        .where(
          and(
            eq(systemAccounts.organizationId, organizationId),
            eq(systemAccounts.purpose, SystemAccountPurpose.EXPENSE_CLEARING),
          ),
        );

      expect(await purchases().create({ ...restaurant, expenseAccountId })).toMatchObject({
        status: "error",
        err: { message: expect.stringContaining("Set the system account expense_clearing") },
      });
    });

    test("the purchase of another organization", async () => {
      const purchaseId = await purchase();
      const otherOrganizationId = await createOrganization(db, TEST_USER_ID);

      const other = PurchasesService.create({
        db,
        userId: TEST_USER_ID,
        organizationId: otherOrganizationId,
        storage,
      });

      expect((await other.get({ purchaseId })).status).toBe("error");
      expect((await other.void({ purchaseId })).status).toBe("error");
    });
  });
});
