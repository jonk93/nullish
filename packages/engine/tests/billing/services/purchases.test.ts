import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import {
  AccountType,
  PeriodStatus,
  VatPaymentMethod,
  VatRemunerationMethod,
  BankMovementStatus,
  DbSchema,
  PurchaseStatus,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import { ServicesSchema } from "@usenullish/nullish-schema/services";
import type { Storage as StorageTypes } from "@usenullish/nullish-schema/storage";
import { Storage } from "@usenullish/nullish-storage";
import { PurchasesService } from "../../../src/billing/services/purchases/purchase";
import { ReconcileMovementService } from "../../../src/banking/services/movement.reconcile";
import { JournalFilesService } from "../../../src/ledger/services/journal/journal.files";
import { UpdateJournalService } from "../../../src/ledger/services/journal/journal.update";
import { DbJournal } from "../../../src/ledger/composites/journal";
import { getJournalEntry, listPostings } from "../../../src/ledger/_helpers/journal";
import {
  TEST_USER_ID,
  createBankRelation,
  createBankStatement,
  createOrganization,
  createVatSettings,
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
  let lossAccountId: string;
  let gainAccountId: string;
  let tipAccountId: string;
  let storage: MemoryStorage;

  const purchases = () =>
    PurchasesService.create({
      db,
      userId: TEST_USER_ID,
      organizationId,
      storage,
    });

  const pay = (
    movementId: string,
    args: Omit<
      Extract<Parameters<ReconcileMovementService["reconcile"]>[0], { type: "purchases" }>,
      "type"
    >,
  ) =>
    ReconcileMovementService.create({
      db,
      userId: TEST_USER_ID,
      movementId,
    }).reconcile({
      type: "purchases",
      ...args,
    });

  const files = (journalEntryId: string) =>
    JournalFilesService.create({
      db,
      userId: TEST_USER_ID,
      journalEntryId,
      storage,
    });

  // Two leaf accounts of a type which no system account uses yet, apart from each other.
  const leafAccounts = async (type: AccountType): Promise<string[]> => {
    const rows = await db
      .select({
        id: accounts.id,
        parentId: accounts.parentId,
        type: accounts.type,
      })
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

  // In the base currency, as the journal balances an entry.
  const balances = async (): Promise<Record<string, bigint>> => {
    const rows = await db
      .select({
        accountId: postings.accountId,
        debit: postings.debit,
        credit: postings.credit,
        exchangeRate: postings.exchangeRate,
      })
      .from(postings)
      .where(eq(postings.organizationId, organizationId));

    const name: Record<string, string> = {
      [expenseAccountId]: "expense",
      [creditorAccountId]: "creditor",
      [clearingAccountId]: "clearing",
      [bankAccountId]: "bank",
      [lossAccountId]: "loss",
      [gainAccountId]: "gain",
      [tipAccountId]: "tip",
    };

    return rows.reduce<Record<string, bigint>>(
      (acc, { accountId, debit, credit, exchangeRate }) => {
        const key = name[accountId] ?? "other";
        const value = BigInt(Math.round(Number(debit - credit) * Number(exchangeRate)));
        return { ...acc, [key]: (acc[key] ?? 0n) + value };
      },
      {},
    );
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
    statementId = await createBankStatement(db, {
      organizationId,
      bankRelationId,
    });

    const [bankRelation] = await db
      .select({ accountId: DbSchema.Core.Bank.BankRelationsSchema.accountId })
      .from(DbSchema.Core.Bank.BankRelationsSchema)
      .where(eq(DbSchema.Core.Bank.BankRelationsSchema.id, bankRelationId));
    assertNonNullish(bankRelation);
    bankAccountId = bankRelation.accountId;

    // The creditor account of the chart, and a liability account no system account uses yet.
    const system = await db
      .select({
        accountId: systemAccounts.accountId,
        purpose: systemAccounts.purpose,
      })
      .from(systemAccounts)
      .where(eq(systemAccounts.organizationId, organizationId));
    creditorAccountId =
      system.find(({ purpose }) => purpose === SystemAccountPurpose.CREDITOR)?.accountId ?? "";
    clearingAccountId =
      (await leafAccounts(AccountType.LIABILITY)).find(
        (id) => !system.some(({ accountId: used }) => used === id),
      ) ?? "";

    lossAccountId =
      system.find(({ purpose }) => purpose === SystemAccountPurpose.EXCHANGE_RATE_LOSSES)
        ?.accountId ?? "";
    gainAccountId =
      system.find(({ purpose }) => purpose === SystemAccountPurpose.EXCHANGE_RATE_GAINS)
        ?.accountId ?? "";
    [expenseAccountId = "", tipAccountId = ""] = (await leafAccounts(AccountType.EXPENSE)).filter(
      (id) => !system.some(({ accountId: used }) => used === id),
    );

    await systemAccount(SystemAccountPurpose.EXPENSE_CLEARING, clearingAccountId);

    await db.insert(periods).values({
      organizationId,
      startOn: day("2026-01-01"),
      endOn: day("2026-12-31"),
    });
  });

  const create = async (values: Record<string, unknown> = {}) => {
    const created = await purchases().create({
      ...restaurant,
      expenseAccountId,
      ...values,
    });
    if (created.status === "error") throw created.err;
    return created.result.purchase;
  };

  describe("entering", () => {
    test("books an expense already paid on its day, against the expense clearing account", async () => {
      const result = await purchases().create({
        ...restaurant,
        expenseAccountId,
        file: {
          fileName: "bill.pdf",
          contentType: "application/pdf",
          content: PDF,
        },
      });

      expect(result).toMatchObject({
        status: "success",
        result: {
          purchase: {
            status: PurchaseStatus.OPEN,
            clearingAccountId,
            paid: true,
          },
          settled: 0n,
          remaining: 9000n,
          files: [{ fileName: "bill.pdf", size: 18 }],
        },
      });
      expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
    });

    test("keeps the file on the journal entry of the purchase", async () => {
      const result = await purchases().create({
        ...restaurant,
        expenseAccountId,
        file: {
          fileName: "bill.pdf",
          contentType: "application/pdf",
          content: PDF,
        },
      });
      if (result.status === "error") throw result.err;
      const { purchase, files: attached } = result.result;

      expect(await files(purchase.journalEntryId).list()).toMatchObject({
        status: "success",
        result: [{ id: attached[0]?.id, journalEntryId: purchase.journalEntryId }],
      });
      expect([...storage.files.keys()]).toEqual([
        `receipts/${organizationId}/${purchase.journalEntryId}/${attached[0]?.id}.pdf`,
      ]);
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

    test("books a purchase in another currency at its exchange rate", async () => {
      await create({ currency: "EUR", exchangeRate: 0.95, amount: 10000n });

      expect(await balances()).toEqual({ expense: 9500n, clearing: -9500n });
    });

    test("needs the exchange rate of another currency, and none for the base currency", async () => {
      expect(
        await purchases().create({
          ...restaurant,
          expenseAccountId,
          currency: "EUR",
        }),
      ).toMatchObject({
        status: "error",
        err: { message: "A purchase in EUR needs its exchange rate to CHF" },
      });
      expect(
        (
          await purchases().create({
            ...restaurant,
            expenseAccountId,
            exchangeRate: 0.95,
          })
        ).status,
      ).toBe("error");
    });

    test("a paid expense without its clearing account says what to do", async () => {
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
        err: {
          message: expect.stringContaining("Set the system account expense_clearing"),
        },
      });
    });
  });

  describe("paying", () => {
    test("settles the expense with its card or bank movement, without booking it again", async () => {
      const { id: purchaseId } = await create();
      const movementId = await movement();

      expect(await purchases().matchPurchases({ movementId })).toMatchObject({
        status: "success",
        result: [
          {
            purchase: { id: purchaseId },
            reasons: ["amount", "date"],
            certain: true,
          },
        ],
      });
      expect(await purchases().matchMovements({ purchaseId })).toMatchObject({
        status: "success",
        result: [
          {
            movement: { id: movementId },
            reasons: ["amount", "date"],
            certain: true,
          },
        ],
      });

      expect(await pay(movementId, { purchases: [{ purchaseId }] })).toMatchObject({
        status: "success",
        result: { status: BankMovementStatus.RECONCILED },
      });

      expect(await purchases().get({ purchaseId })).toMatchObject({
        status: "success",
        result: {
          purchase: { status: PurchaseStatus.SETTLED },
          settled: 9000n,
          remaining: 0n,
        },
      });
      // The expense once, the clearing account empty, the money gone from the bank.
      expect(await balances()).toEqual({
        expense: 9000n,
        clearing: 0n,
        bank: -9000n,
      });
      expect(await purchases().matchMovements({ purchaseId })).toEqual({
        status: "success",
        result: [],
      });
    });

    test("pays an invoice in two movements and two invoices with one", async () => {
      const invoice = async (supplier: string, amount: bigint, paymentReference?: string) =>
        (
          await create({
            supplier,
            paid: false,
            issuedOn: day("2026-11-01"),
            dueOn: day("2026-11-30"),
            amount,
            paymentReference,
          })
        ).id;

      const rent = await invoice("Landlord", 10000n);
      const first = await pay(await movement({ amount: -4000n }), {
        purchases: [{ purchaseId: rent, amount: 4000n }],
      });
      expect(first.status).toBe("success");
      expect(await purchases().get({ purchaseId: rent })).toMatchObject({
        result: { purchase: { status: PurchaseStatus.OPEN }, remaining: 6000n },
      });

      const phone = await invoice("Swisscom", 3000n, "RF18 5390 0754 7034");
      const collective = await movement({
        amount: -9000n,
        creditorReference: "RF18539007547034",
      });

      expect(await purchases().matchPurchases({ movementId: collective })).toMatchObject({
        result: [
          {
            purchase: { id: phone },
            reasons: ["reference", "date"],
            certain: false,
          },
        ],
      });

      const second = await pay(collective, {
        purchases: [{ purchaseId: rent }, { purchaseId: phone }],
      });
      expect(second.status).toBe("success");

      expect(await purchases().list({ status: PurchaseStatus.OPEN })).toEqual({
        status: "success",
        result: [],
      });
      expect(await balances()).toEqual({
        expense: 13000n,
        creditor: 0n,
        bank: -13000n,
      });
    });

    test("pays an invoice and a paid expense, on two clearing accounts, with one movement", async () => {
      const paid = await create();
      const invoice = await create({ paid: false, amount: 1000n });

      const result = await pay(await movement({ amount: -10000n }), {
        purchases: [{ purchaseId: paid.id }, { purchaseId: invoice.id }],
      });

      expect(result.status).toBe("success");
      expect(await balances()).toEqual({
        expense: 10000n,
        clearing: 0n,
        creditor: 0n,
        bank: -10000n,
      });
    });

    test("proposes the supplier around the date when the amount differs, e.g. with a tip", async () => {
      const { id: purchaseId } = await create();
      const movementId = await movement({
        amount: -10000n,
        description: "KRONENHALLE ZH",
      });

      expect(await purchases().matchPurchases({ movementId })).toMatchObject({
        result: [
          {
            purchase: { id: purchaseId },
            reasons: ["date", "supplier"],
            certain: false,
          },
        ],
      });
    });
  });

  describe("differences", () => {
    beforeEach(() => {
      spyOn(console, "error").mockImplementation(() => {});
    });

    test("a movement which pays more asks what the difference is", async () => {
      const { id: purchaseId } = await create();

      expect(
        await pay(await movement({ amount: -10000n }), {
          purchases: [{ purchaseId }],
        }),
      ).toMatchObject({
        status: "error",
        err: {
          message:
            "The movement pays 10000, the purchases take 9000. Correct the amount of the purchase, pay only a part of it, or give the account of the difference",
        },
      });
      expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
    });

    test("books a tip on the account of the difference", async () => {
      const { id: purchaseId } = await create();

      const result = await pay(await movement({ amount: -10000n }), {
        purchases: [{ purchaseId }],
        differenceAccountId: tipAccountId,
      });

      expect(result.status).toBe("success");
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: { purchase: { status: PurchaseStatus.SETTLED }, remaining: 0n },
      });
      expect(await balances()).toEqual({
        expense: 9000n,
        clearing: 0n,
        tip: 1000n,
        bank: -10000n,
      });
    });

    test("books a discount, paid less than the invoice, as a credit on the account of the difference", async () => {
      const { id: purchaseId } = await create({ paid: false, amount: 10000n });

      const result = await pay(await movement({ amount: -9800n }), {
        purchases: [{ purchaseId }],
        differenceAccountId: tipAccountId,
      });

      expect(result.status).toBe("success");
      expect(await balances()).toEqual({
        expense: 10000n,
        creditor: 0n,
        tip: -200n,
        bank: -9800n,
      });
    });

    test("corrects the purchase instead: its amount, and its booking with it", async () => {
      const purchase = await create();
      const entry = await db.transaction((tx) =>
        getJournalEntry({ tx, journalId: purchase.journalEntryId }),
      );

      const updated = await purchases().update({
        purchaseId: purchase.id,
        values: { version: purchase.version, amount: 10000n, description: "With the tip" },
      });

      expect(updated).toMatchObject({
        status: "success",
        result: {
          purchase: { amount: 10000n, journalEntryId: purchase.journalEntryId },
          remaining: 10000n,
        },
      });
      // The same entry, corrected: no reversal in the journal.
      expect(
        await db.transaction((tx) => getJournalEntry({ tx, journalId: purchase.journalEntryId })),
      ).toMatchObject({ number: entry.number, version: entry.version + 1 });
      expect(await balances()).toEqual({ expense: 10000n, clearing: -10000n });

      expect(
        (
          await pay(await movement({ amount: -10000n }), {
            purchases: [{ purchaseId: purchase.id }],
          })
        ).status,
      ).toBe("success");
      expect(await balances()).toEqual({
        expense: 10000n,
        clearing: 0n,
        bank: -10000n,
      });
    });
  });

  describe("across currencies", () => {
    const eur = { currency: "EUR", exchangeRate: 0.95, amount: 10000n };

    test("a purchase in EUR paid with a CHF card leaves an exchange loss", async () => {
      const { id: purchaseId } = await create(eur);
      const movementId = await movement({ amount: -9620n });

      // 95.00 at the rate of the purchase, 96.20 paid: about the same.
      expect(await purchases().matchPurchases({ movementId })).toMatchObject({
        result: [
          {
            purchase: { id: purchaseId },
            reasons: ["amount", "date"],
            certain: false,
          },
        ],
      });

      expect(
        (await pay(movementId, { purchases: [{ purchaseId, amount: eur.amount }] })).status,
      ).toBe("success");

      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: {
          purchase: { status: PurchaseStatus.SETTLED },
          settled: 10000n,
          remaining: 0n,
        },
      });
      expect(await balances()).toEqual({
        expense: 9500n,
        clearing: 0n,
        bank: -9620n,
        loss: 120n,
      });
    });

    test("and an exchange gain when the bank took less", async () => {
      const { id: purchaseId } = await create(eur);

      expect(
        (
          await pay(await movement({ amount: -9400n }), {
            purchases: [{ purchaseId, amount: eur.amount }],
          })
        ).status,
      ).toBe("success");
      expect(await balances()).toEqual({
        expense: 9500n,
        clearing: 0n,
        bank: -9400n,
        gain: -100n,
      });
    });

    test("the account of the difference takes it instead, e.g. with the fee of the card", async () => {
      const { id: purchaseId } = await create(eur);

      expect(
        (
          await pay(await movement({ amount: -9620n }), {
            purchases: [{ purchaseId, amount: eur.amount }],
            differenceAccountId: tipAccountId,
          })
        ).status,
      ).toBe("success");
      expect(await balances()).toEqual({
        expense: 9500n,
        clearing: 0n,
        bank: -9620n,
        tip: 120n,
      });
    });

    test("a part of a purchase in EUR paid in CHF", async () => {
      const { id: purchaseId } = await create(eur);

      expect(
        (
          await pay(await movement({ amount: -4800n }), {
            purchases: [{ purchaseId, amount: 5000n }],
          })
        ).status,
      ).toBe("success");
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: {
          purchase: { status: PurchaseStatus.OPEN },
          settled: 5000n,
          remaining: 5000n,
        },
      });
      expect(await balances()).toEqual({
        expense: 9500n,
        clearing: -4750n,
        bank: -4800n,
        loss: 50n,
      });
    });

    test("a purchase in EUR paid from a EUR account, at its own rate unless told otherwise", async () => {
      const first = await create(eur);
      expect(
        (
          await pay(await movement({ amount: -10000n, currency: "EUR" }), {
            purchases: [{ purchaseId: first.id }],
          })
        ).status,
      ).toBe("success");
      expect(await balances()).toEqual({
        expense: 9500n,
        clearing: 0n,
        bank: -9500n,
      });

      const second = await create(eur);
      expect(
        (
          await pay(await movement({ amount: -10000n, currency: "EUR" }), {
            purchases: [{ purchaseId: second.id }],
            exchangeRate: 0.97,
          })
        ).status,
      ).toBe("success");
      expect(await balances()).toEqual({
        expense: 19000n,
        clearing: 0n,
        bank: -19200n,
        loss: 200n,
      });
    });

    test("a purchase in CHF paid from a EUR account needs the rate of the payment", async () => {
      spyOn(console, "error").mockImplementation(() => {});
      const { id: purchaseId } = await create();
      const movementId = await movement({ amount: -9500n, currency: "EUR" });

      expect((await pay(movementId, { purchases: [{ purchaseId, amount: 9000n }] })).status).toBe(
        "error",
      );
      expect(
        (
          await pay(movementId, {
            purchases: [{ purchaseId, amount: 9000n }],
            exchangeRate: 0.95,
          })
        ).status,
      ).toBe("success");
      // 95.00 EUR at 0.95 are 90.25 CHF, 0.25 more than the purchase.
      expect(await balances()).toEqual({
        expense: 9000n,
        clearing: 0n,
        bank: -9025n,
        loss: 25n,
      });
    });
  });

  describe("correcting", () => {
    beforeEach(() => {
      spyOn(console, "error").mockImplementation(() => {});
    });

    test("moves a purchase to another day, account and kind", async () => {
      const purchase = await create();

      const updated = await purchases().update({
        purchaseId: purchase.id,
        values: {
          version: purchase.version,
          issuedOn: day("2026-11-04"),
          expenseAccountId: tipAccountId,
          paid: false,
          dueOn: day("2026-12-04"),
        },
      });

      expect(updated).toMatchObject({
        status: "success",
        result: {
          purchase: { paid: false, clearingAccountId: creditorAccountId },
        },
      });
      expect(await balances()).toEqual({ tip: 9000n, creditor: -9000n });
      expect(
        await db.transaction((tx) => getJournalEntry({ tx, journalId: purchase.journalEntryId })),
      ).toMatchObject({ validOn: day("2026-11-04") });
    });

    test("changes its currency while nothing is paid, and needs the new rate", async () => {
      const purchase = await create();

      expect(
        (
          await purchases().update({
            purchaseId: purchase.id,
            values: { version: purchase.version, currency: "EUR" },
          })
        ).status,
      ).toBe("error");
      expect(
        (
          await purchases().update({
            purchaseId: purchase.id,
            values: { version: purchase.version, currency: "EUR", exchangeRate: 0.95 },
          })
        ).status,
      ).toBe("success");
      expect(await balances()).toEqual({ expense: 8550n, clearing: -8550n });
    });

    test("once a movement has paid a part, keeps what was paid as it was booked", async () => {
      const purchase = await create({ paid: false, amount: 10000n });
      await pay(await movement({ amount: -4000n }), {
        purchases: [{ purchaseId: purchase.id, amount: 4000n }],
      });
      const update = async (values: Record<string, unknown>) => {
        const current = await purchases().get({ purchaseId: purchase.id });
        if (current.status === "error") throw current.err;
        return purchases().update({
          purchaseId: purchase.id,
          values: { version: current.result.purchase.version, ...values },
        });
      };

      expect((await update({ amount: 3000n })).status).toBe("error");
      expect((await update({ currency: "EUR", exchangeRate: 0.95 })).status).toBe("error");
      expect((await update({ paid: true })).status).toBe("error");

      // Lowered to what was paid, it is settled. Raised again, a rest is due.
      expect(await update({ amount: 4000n })).toMatchObject({
        result: { purchase: { status: PurchaseStatus.SETTLED }, remaining: 0n },
      });
      expect(await update({ amount: 5000n, supplier: "Landlord" })).toMatchObject({
        result: {
          purchase: { status: PurchaseStatus.OPEN, supplier: "Landlord" },
          remaining: 1000n,
        },
      });
      expect(await balances()).toEqual({
        expense: 5000n,
        creditor: -1000n,
        bank: -4000n,
      });
    });

    test("the journal refuses to edit the booking of a purchase directly", async () => {
      const purchase = await create();
      const { entry, entryPostings } = await db.transaction(async (tx) => ({
        entry: await getJournalEntry({
          tx,
          journalId: purchase.journalEntryId,
        }),
        entryPostings: await listPostings({
          tx,
          journalId: purchase.journalEntryId,
        }),
      }));

      const result = await UpdateJournalService.create({
        db,
        userId: TEST_USER_ID,
        journalId: purchase.journalEntryId,
      }).update({
        values: {
          entry: {
            validOn: entry.validOn,
            reference: entry.reference,
            version: entry.version,
          },
          postings: entryPostings.map(({ id, version, debit, credit, ...rest }) => ({
            ...rest,
            id,
            version,
            debit: debit > 0n ? 5000n : 0n,
            credit: credit > 0n ? 5000n : 0n,
          })),
        },
      });

      expect(result).toMatchObject({
        status: "error",
        err: {
          message: expect.stringContaining("correct or void the purchase instead"),
        },
      });

      const store = DbJournal.create({ db, userId: TEST_USER_ID });
      expect((await store.delete({ pKey: purchase.journalEntryId })).status).toBe("error");
      expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
    });

    test("and so does the database, whatever writes to it", async () => {
      const purchase = await create();
      const table = DbSchema.Billing.Purchases.PurchasesSchema;

      await expect(
        db.transaction((tx) =>
          tx
            .update(postings)
            .set({ currency: "EUR", exchangeRate: 1.5 })
            .where(eq(postings.journalEntryId, purchase.journalEntryId)),
        ),
      ).rejects.toThrow();
      await expect(
        db.transaction((tx) =>
          tx.update(table).set({ amount: 1n }).where(eq(table.id, purchase.id)),
        ),
      ).rejects.toThrow();
      expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
    });
  });

  describe("voiding", () => {
    beforeEach(() => {
      spyOn(console, "error").mockImplementation(() => {});
    });

    test("reverses the booking and keeps its files", async () => {
      const result = await purchases().create({
        ...restaurant,
        expenseAccountId,
        file: {
          fileName: "bill.pdf",
          contentType: "application/pdf",
          content: PDF,
        },
      });
      const purchaseId = result.status === "success" ? result.result.purchase.id : "";

      expect(await purchases().void({ purchaseId })).toMatchObject({
        status: "success",
        result: {
          purchase: { status: PurchaseStatus.VOID },
          files: [{ fileName: "bill.pdf" }],
        },
      });
      expect(await balances()).toEqual({ expense: 0n, clearing: 0n });
      expect(
        (await purchases().update({ purchaseId, values: { version: 1, amount: 1n } })).status,
      ).toBe("error");
      expect((await purchases().void({ purchaseId })).status).toBe("error");
    });

    test("not once a movement has paid it", async () => {
      const { id: purchaseId } = await create();
      await pay(await movement(), { purchases: [{ purchaseId }] });

      expect((await purchases().void({ purchaseId })).status).toBe("error");
    });
  });

  describe("refuses", () => {
    beforeEach(() => {
      spyOn(console, "error").mockImplementation(() => {});
    });

    test("money which came in, a purchase twice and a settled purchase", async () => {
      const { id: purchaseId } = await create();

      expect(
        (
          await pay(await movement({ amount: 9000n }), {
            purchases: [{ purchaseId }],
          })
        ).status,
      ).toBe("error");
      expect(
        (
          await pay(await movement(), {
            purchases: [{ purchaseId }, { purchaseId }],
          })
        ).status,
      ).toBe("error");
      expect(
        (
          await pay(await movement(), {
            purchases: [{ purchaseId, amount: 9001n }],
          })
        ).status,
      ).toBe("error");

      await pay(await movement(), { purchases: [{ purchaseId }] });
      expect((await pay(await movement(), { purchases: [{ purchaseId }] })).status).toBe("error");
    });

    test("the purchase of another organization", async () => {
      const { id: purchaseId } = await create();
      const otherOrganizationId = await createOrganization(db, TEST_USER_ID);

      const other = PurchasesService.create({
        db,
        userId: TEST_USER_ID,
        organizationId: otherOrganizationId,
        storage,
      });

      expect((await other.get({ purchaseId })).status).toBe("error");
      expect((await other.void({ purchaseId })).status).toBe("error");
      expect((await other.update({ purchaseId, values: { version: 1, amount: 1n } })).status).toBe(
        "error",
      );
      expect((await other.matchMovements({ purchaseId })).status).toBe("error");
    });
  });

  describe("purchase accounting invariants", () => {
    const inputVatRate = async () => {
      await createVatSettings(db, {
        organizationId,
        remunerationMethod: VatRemunerationMethod.AGREED,
        paymentMethod: VatPaymentMethod.EFFECTIVE,
      });
      const rates = DbSchema.Core.Vat.VatRatesSchema;
      const [rate] = await db
        .select()
        .from(rates)
        .where(and(eq(rates.organizationId, organizationId), eq(rates.code, "VM81")));
      assertNonNullish(rate);
      return rate.id;
    };

    test("voids a VAT purchase and reverses the expense, clearing and input tax", async () => {
      const { id: purchaseId } = await create({ amount: 10810n, vatRateId: await inputVatRate() });
      const result = await purchases().void({ purchaseId });
      if (result.status === "error") throw result.err;
      expect(result.result.purchase.status).toBe(PurchaseStatus.VOID);
      expect(await balances()).toMatchObject({ expense: 0n, clearing: 0n, other: 0n });
    });

    test("leaves no file behind when a deferred booking check rejects the purchase", async () => {
      const vatRateId = await inputVatRate();
      const [inputTax] = await db
        .select()
        .from(systemAccounts)
        .where(
          and(
            eq(systemAccounts.organizationId, organizationId),
            eq(systemAccounts.purpose, SystemAccountPurpose.TAX_PRE_MATERIAL),
          ),
        );
      assertNonNullish(inputTax);
      const result = await purchases().create({
        ...restaurant,
        amount: 10810n,
        expenseAccountId,
        vatRateId,
        clearingAccountId: inputTax.accountId,
        file: { fileName: "bill.pdf", contentType: "application/pdf", content: PDF },
      });
      expect(result.status).toBe("error");
      expect(await purchases().list()).toMatchObject({ result: [] });
      expect(storage.files.size).toBe(0);
    });

    test("cannot move a booked expense out of a closed year", async () => {
      const { id: purchaseId } = await create();
      await db
        .update(periods)
        .set({ status: PeriodStatus.CLOSED })
        .where(eq(periods.organizationId, organizationId));
      await db.insert(periods).values({
        organizationId,
        startOn: day("2027-01-01"),
        endOn: day("2027-12-31"),
      });
      const result = await purchases().update({
        purchaseId,
        values: { version: 1, issuedOn: day("2027-02-03") },
      });
      expect(result.status).toBe("error");
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: { purchase: { issuedOn: restaurant.issuedOn } },
      });
    });

    test("a foreign payment needs an explicit bank rate when its purchases disagree", async () => {
      const first = await create({ currency: "EUR", exchangeRate: 0.9, amount: 10000n });
      const second = await create({ currency: "EUR", exchangeRate: 1, amount: 10000n });
      const movementId = await movement({ currency: "EUR", amount: -20000n });
      const parts = [{ purchaseId: first.id }, { purchaseId: second.id }];
      for (const order of [parts, parts.toReversed()]) {
        expect((await pay(movementId, { purchases: order })).status).toBe("error");
      }
      expect((await pay(movementId, { purchases: parts, exchangeRate: 0.95 })).status).toBe(
        "success",
      );
      expect(await balances()).toEqual({ expense: 19000n, clearing: 0n, bank: -19000n });
    });

    test("two rounded instalments clear the original base amount exactly", async () => {
      const { id: purchaseId } = await create({
        currency: "EUR",
        exchangeRate: 0.93,
        amount: 10010n,
      });
      for (let i = 0; i < 2; i++) {
        const result = await pay(await movement({ amount: -4655n }), {
          purchases: [{ purchaseId, amount: 5005n }],
        });
        if (result.status === "error") throw result.err;
      }
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: { remaining: 0n, purchase: { status: PurchaseStatus.SETTLED } },
      });
      const [balance] = await client`
        SELECT sum(round((debit - credit) * exchange_rate))::text AS amount
        FROM ledger.postings WHERE account_id = ${clearingAccountId}
      `;
      expect(balance?.amount).toBe("0");
    });

    test("the difference cannot be charged back to the purchase clearing account", async () => {
      const { id: purchaseId } = await create();
      const result = await pay(await movement({ amount: -9500n }), {
        purchases: [{ purchaseId }],
        differenceAccountId: clearingAccountId,
      });
      expect(result.status).toBe("error");
    });

    test("a reference-only correction preserves journal postings across retries", async () => {
      const { id: purchaseId, journalEntryId } = await create();
      const lines = () =>
        db
          .select()
          .from(postings)
          .where(eq(postings.journalEntryId, journalEntryId))
          .orderBy(postings.id);
      const original = await lines();
      const edit = () =>
        purchases().update({ purchaseId, values: { version: 1, paymentReference: "RF123456" } });
      const first = await edit();
      if (first.status === "error") throw first.err;
      const retry = await edit();
      if (retry.status === "error") throw retry.err;
      expect(await lines()).toEqual(original);
      expect(retry.result.purchase.version).toBe(first.result.purchase.version);
    });

    test("a void document keeps its original amount and has nothing due", async () => {
      const { id: purchaseId } = await create();
      expect(await purchases().void({ purchaseId })).toMatchObject({
        result: {
          purchase: { status: PurchaseStatus.VOID, amount: restaurant.amount },
          remaining: 0n,
          settled: 0n,
        },
      });
    });

    test("the service schema accepts fresh and fully settled summaries", async () => {
      const { id: purchaseId } = await create();
      const validate = async () => {
        const result = await purchases().get({ purchaseId });
        if (result.status === "error") throw result.err;
        return ServicesSchema.PurchasesSchema.PurchaseSummarySchema.safeParse(result.result)
          .success;
      };
      const fresh = await validate();
      expect((await pay(await movement(), { purchases: [{ purchaseId }] })).status).toBe("success");
      expect([fresh, await validate()]).toEqual([true, true]);
    });

    test("matches a wallet recipient reference even when the purchase is in CHF", async () => {
      const address = "0x" + "a".repeat(40);
      const { id: purchaseId } = await create({ paymentReference: address });
      const movementId = await movement({
        currency: "ZCHF",
        amount: -90000000000000000000n,
        counterpartyName: address,
        walletEvent: "transfer",
      });
      expect(await purchases().matchPurchases({ movementId })).toMatchObject({
        result: [{ purchase: { id: purchaseId }, reasons: expect.arrayContaining(["reference"]) }],
      });
      expect(await purchases().matchMovements({ purchaseId })).toMatchObject({
        result: [{ movement: { id: movementId }, reasons: expect.arrayContaining(["reference"]) }],
      });
    });
  });

  describe("entering and settling in one transaction", () => {
    test("concurrent submissions for one movement book a single expense and a single receipt", async () => {
      const movementId = await movement();
      const submit = () =>
        purchases().create({
          ...restaurant,
          expenseAccountId,
          movementId,
          file: { fileName: "bill.pdf", contentType: "application/pdf", content: PDF },
        });
      const results = await Promise.all([submit(), submit()]);
      expect(results.map((result) => result.status).sort()).toEqual(["error", "success"]);
      expect(await purchases().list()).toMatchObject({
        result: [
          {
            purchase: { status: PurchaseStatus.SETTLED },
            remaining: 0n,
            settlements: [{ movementId, bankRelationId, bookedOn: day("2026-11-05") }],
          },
        ],
      });
      expect(storage.files.size).toBe(1);
      expect(await balances()).toEqual({ expense: 9000n, clearing: 0n, bank: -9000n });
    });

    test("rejects mismatched movements before creating a purchase", async () => {
      expect(
        await purchases().create({
          ...restaurant,
          expenseAccountId,
          movementId: crypto.randomUUID(),
        }),
      ).toMatchObject({
        status: "error",
        err: { message: "Movement not found" },
      });
      for (const values of [{ amount: -8000n }, { currency: "EUR" }, { amount: 9000n }]) {
        const result = await purchases().create({
          ...restaurant,
          expenseAccountId,
          movementId: await movement(values),
        });
        expect(result.status).toBe("error");
      }
      expect(await purchases().list()).toMatchObject({ result: [] });
      expect(await balances()).toEqual({});
    });

    test("a receipt shortcut cannot take a movement from a second organization of the same user", async () => {
      const other = await createOrganization(db, TEST_USER_ID);
      const bankRelationId = await createBankRelation(db, other);
      const statementId = await createBankStatement(db, { organizationId: other, bankRelationId });
      const movementId = await movement({ organizationId: other, bankRelationId, statementId });
      expect(await purchases().matchPurchases({ movementId })).toMatchObject({ result: [] });
      expect(
        await purchases().create({ ...restaurant, expenseAccountId, movementId }),
      ).toMatchObject({
        status: "error",
        err: { message: "Payment not found" },
      });
      expect(await balances()).toEqual({});
    });

    test("rejects ambiguous corrections and missing purchases without consuming the movement", async () => {
      const { id: purchaseId, version } = await create();
      const id = await movement();
      for (const part of [
        { purchaseId, correct: true },
        { purchaseId, correct: true, version, amount: 9000n },
        { purchaseId: crypto.randomUUID() },
      ]) {
        expect((await pay(id, { purchases: [part] })).status).toBe("error");
      }
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: { purchase: { version }, settled: 0n },
      });
      expect((await pay(id, { purchases: [{ purchaseId, version }] })).status).toBe("success");
    });

    test("a missing or circular FX account leaves the foreign purchase open", async () => {
      const { id: purchaseId } = await create({
        amount: 10000n,
        currency: "EUR",
        exchangeRate: 0.95,
        clearingAccountId: gainAccountId,
      });
      const id = await movement();
      const parts = [{ purchaseId, amount: 10000n }];
      expect(await pay(id, { purchases: parts })).toMatchObject({
        status: "error",
        err: { message: expect.stringContaining("clearing account") },
      });
      await db
        .delete(systemAccounts)
        .where(
          and(
            eq(systemAccounts.organizationId, organizationId),
            eq(systemAccounts.purpose, SystemAccountPurpose.EXCHANGE_RATE_GAINS),
          ),
        );
      expect(await pay(id, { purchases: parts })).toMatchObject({
        status: "error",
        err: { message: expect.stringContaining("exchange gains") },
      });
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: { remaining: 10000n, settled: 0n },
      });
    });

    test("a failed settlement rolls back the correction, and a retry settles the difference once", async () => {
      const purchase = await create();
      const movementId = await movement({ amount: -9500n });
      const parts = [{ purchaseId: purchase.id, version: purchase.version, correct: true }];
      expect((await pay(movementId, { purchases: parts, exchangeRate: 2 })).status).toBe("error");
      expect(await purchases().get({ purchaseId: purchase.id })).toMatchObject({
        result: { purchase, remaining: 9000n },
      });
      expect(await balances()).toEqual({ expense: 9000n, clearing: -9000n });
      expect((await pay(movementId, { purchases: parts })).status).toBe("success");
      expect((await pay(movementId, { purchases: parts })).status).toBe("error");
      expect(await balances()).toEqual({ expense: 9500n, clearing: 0n, bank: -9500n });
    });

    test("a partial payment invalidates a stale edit and a stale correction", async () => {
      const { id: purchaseId, version } = await create();
      expect(
        (
          await pay(await movement({ amount: -4000n }), {
            purchases: [{ purchaseId, version, amount: 4000n }],
          })
        ).status,
      ).toBe("success");
      expect(
        (await purchases().update({ purchaseId, values: { version, amount: 9500n } })).status,
      ).toBe("error");
      const next = await movement({ amount: -5500n });
      expect(
        (await pay(next, { purchases: [{ purchaseId, version, correct: true }] })).status,
      ).toBe("error");
      expect(
        (await pay(next, { purchases: [{ purchaseId, version: version + 1, correct: true }] }))
          .status,
      ).toBe("success");
      expect(await balances()).toEqual({ expense: 9500n, clearing: 0n, bank: -9500n });
    });

    test("a foreign instalment cannot turn the unallocated balance into a gain", async () => {
      const { id: purchaseId } = await create({
        amount: 100000n,
        currency: "EUR",
        exchangeRate: 0.95,
      });
      const id = await movement({ amount: -9500n });
      expect((await pay(id, { purchases: [{ purchaseId }] })).status).toBe("error");
      expect((await pay(id, { purchases: [{ purchaseId, amount: 10000n }] })).status).toBe(
        "success",
      );
      expect(await purchases().get({ purchaseId })).toMatchObject({
        result: { remaining: 90000n, settled: 10000n },
      });
      expect(await balances()).toEqual({ expense: 95000n, clearing: -85500n, bank: -9500n });
    });

    test("two overlapping allocations cannot both clear the same balance", async () => {
      const a = await create();
      const b = await create();
      const parts = [{ purchaseId: a.id }, { purchaseId: b.id }];
      const first = await movement({ amount: -18000n });
      const second = await movement({ amount: -18000n });
      const results = await Promise.all([
        pay(first, { purchases: parts }),
        pay(second, { purchases: parts.toReversed() }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["error", "success"]);
      expect(await balances()).toEqual({ expense: 18000n, clearing: 0n, bank: -18000n });
    });
  });
});
