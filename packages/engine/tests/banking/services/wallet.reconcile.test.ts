import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import {
  AccountType,
  BankMovementStatus,
  DbSchema,
  InvoiceStatus,
  SAVINGS_V2,
} from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { ReconcileWalletService } from "../../../src/banking/services/_wallet.reconcile";
import { OpenInvoiceService } from "../../../src/billing/services/invoices/invoice.open";
import {
  TEST_USER_ID,
  createBankStatement,
  createClient,
  createDraftInvoice,
  createLine,
  createOrganization,
  randomDedupeHash,
  resetDb,
  seedUsers,
} from "../../_test-utils";

type Wallet = Records["Core"]["BankRelations"]["Select"] & { statementId: string };

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });
const relations = DbSchema.Core.Bank.BankRelationsSchema;
const movements = DbSchema.Banking.Movements.MovementsSchema;
const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
const invoices = DbSchema.Billing.Invoices.InvoicesSchema;
const ADDRESS = "0x" + "1".repeat(40);
const OTHER = "0x" + "2".repeat(40);
const EXTERNAL = "0x" + "3".repeat(40);
const ZCHF = 10n ** 18n;

describe("ReconcileWalletService", () => {
  let organizationId: string;
  let wallet: Wallet;
  let savings: Wallet;
  let other: Wallet;

  const createWallet = async (accountId: string, walletAddress: string, walletSavings = false) => {
    const relation = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT auth.set_current_user_id(${TEST_USER_ID})`);
      const [row] = await tx
        .insert(relations)
        .values({
          organizationId,
          name: "Wallet",
          walletAddress,
          walletChainId: 1,
          walletSavings,
          autoReconcile: true,
          currency: "ZCHF",
          accountId,
        })
        .returning();
      return RecordsSchema.Core.BankSchema.SelectBankRelationsSchema.parse(row);
    });
    const statementId = await createBankStatement(db, {
      organizationId,
      bankRelationId: relation.id,
    });
    return { ...relation, statementId };
  };

  const movement = (source: Wallet, values: Partial<typeof movements.$inferInsert>) => ({
    organizationId,
    bankRelationId: source.id,
    statementId: source.statementId,
    bankReference: "0x" + "a".repeat(64),
    dedupeHash: randomDedupeHash(),
    bookedOn: new Date("2026-01-05"),
    amount: ZCHF,
    currency: "ZCHF",
    walletEvent: "transfer" as const,
    counterpartyName: SAVINGS_V2,
    ...values,
  });

  const reconcile = (bankRelation = wallet) =>
    ReconcileWalletService.create({ db, userId: TEST_USER_ID, bankRelation }).reconcile();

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
    await db.insert(DbSchema.Ledger.Periods.PeriodsSchema).values({
      organizationId,
      startOn: new Date("2026-01-01"),
      endOn: new Date("2026-12-31"),
    });
    const assets = await db
      .select()
      .from(accounts)
      .where(eq(accounts.organizationId, organizationId));
    const parents = new Set(assets.map(({ parentId }) => parentId));
    const [first, second] = assets.filter(
      ({ id, type }) => type === AccountType.ASSET && !parents.has(id),
    );
    assertNonNullish(first);
    assertNonNullish(second);
    wallet = await createWallet(first.id, ADDRESS);
    other = await createWallet(second.id, OTHER);
    savings = await createWallet(second.id, ADDRESS, true);
  });

  test("an internal transfer awaiting its other side cannot settle an invoice", async () => {
    const clientId = await createClient(db, organizationId);
    const invoiceId = await createDraftInvoice(db, { organizationId, clientId });
    await createLine(db, invoiceId, "Item", { unitPrice: 100n });
    const result = await OpenInvoiceService.create({ db, userId: TEST_USER_ID, invoiceId }).open();
    if (result.status === "error") throw result.err;
    const [invoice] = await db.select().from(invoices).where(eq(invoices.id, invoiceId));
    assertNonNullish(invoice?.paymentReference);
    const creditorReference = invoice.paymentReference;

    await db
      .insert(movements)
      .values([
        movement(wallet, { counterpartyName: OTHER, creditorReference }),
        movement(wallet, { counterpartyName: SAVINGS_V2, creditorReference }),
      ]);
    expect(await reconcile()).toBe(0);
    expect((await db.select().from(invoices).where(eq(invoices.id, invoiceId)))[0]?.status).toBe(
      InvoiceStatus.OPEN,
    );

    await db
      .insert(movements)
      .values(movement(wallet, { counterpartyName: EXTERNAL, creditorReference }));
    expect(await reconcile()).toBe(1);
  });

  test("does not pair interest, an unrelated module or a different transfer in the same transaction", async () => {
    await db
      .insert(movements)
      .values([
        movement(wallet, { amount: -ZCHF }),
        movement(savings, { walletEvent: "InterestCollected" }),
        movement(savings, { walletEvent: "Saved", counterpartyName: EXTERNAL }),
        movement(wallet, { counterpartyName: OTHER }),
        movement(other, { counterpartyName: ADDRESS, amount: -ZCHF }),
      ]);

    expect(await reconcile()).toBe(0);
    expect(await reconcile(savings)).toBe(0);
    expect(await reconcile(other)).toBe(0);
  });

  test("requires savings matches to be unique from either side", async () => {
    await db
      .insert(movements)
      .values([
        movement(wallet, { amount: -ZCHF }),
        movement(wallet, { amount: -ZCHF }),
        movement(savings, { walletEvent: "Saved" }),
      ]);

    expect(await reconcile()).toBe(0);
    expect(await reconcile(savings)).toBe(0);
  });

  test("opposite syncs book a withdrawal only once", async () => {
    await db
      .insert(movements)
      .values([
        movement(wallet, {}),
        movement(savings, { walletEvent: "Withdrawn", amount: -ZCHF }),
      ]);

    const counts = await Promise.all([reconcile(), reconcile(savings)]);
    expect(counts.toSorted()).toEqual([0, 1]);
    const rows = await db
      .select()
      .from(movements)
      .where(eq(movements.organizationId, organizationId));
    expect(rows.map(({ status }) => status)).toEqual([
      BankMovementStatus.RECONCILED,
      BankMovementStatus.RECONCILED,
    ]);
  });

  test("keeps the last candidate when earlier pages shrink and refreshes once per posting run", async () => {
    const pair = (date: string) => {
      const dedupeHash = randomDedupeHash();
      const bookedOn = new Date(date);
      return [
        movement(wallet, { counterpartyName: OTHER, dedupeHash, bookedOn }),
        movement(other, { counterpartyName: ADDRESS, dedupeHash, bookedOn, amount: -ZCHF }),
      ];
    };
    await db
      .insert(movements)
      .values([
        ...pair("2026-01-01"),
        ...Array.from({ length: 99 }, () => movement(wallet, { counterpartyName: EXTERNAL })),
        ...pair("2026-01-10"),
      ]);

    const refresh = spyOn(db, "execute");
    try {
      expect(await reconcile()).toBe(2);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(await reconcile()).toBe(0);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      refresh.mockRestore();
    }
  });
});
