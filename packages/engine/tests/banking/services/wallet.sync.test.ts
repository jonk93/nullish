import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, inArray, sql } from "drizzle-orm";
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
import { OpenInvoiceService } from "../../../src/billing/services/invoices/invoice.open";
import type { InvoiceServiceArgs } from "../../../src/billing/services/invoices/_invoice";
import {
  SyncWalletService,
  type SyncWalletServiceArgs,
} from "../../../src/banking/services/wallet.sync";
import {
  TEST_USER_ID,
  createBankRelation,
  createClient,
  createDraftInvoice,
  createLine,
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
} from "../../_test-utils";

const bankRelations = DbSchema.Core.Bank.BankRelationsSchema;
const statements = DbSchema.Banking.Statements.StatementsSchema;
const movements = DbSchema.Banking.Movements.MovementsSchema;
const invoices = DbSchema.Billing.Invoices.InvoicesSchema;
const periods = DbSchema.Ledger.Periods.PeriodsSchema;
const postings = DbSchema.Ledger.Journal.PostingsSchema;
const accountingSettings = DbSchema.Core.Accounting.AccountingSettingsSchema;

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

const WALLET = "0x963ec454423cd543db08bc38fc7b3036b425b301";
const PAYER = "0x5a57dd9c623e1403af1d810673183d89724a4e0c";
const REFERENCE = "48291736501928374615";
const ZCHF = 10n ** 18n;

interface Transfer {
  txHash: string;
  created: string;
  from: string;
  to: string;
  amount: string;
  balanceFrom: string;
  balanceTo: string;
}

interface Reference {
  txHash: string;
  from: string;
  to: string;
  amount: string;
  reference: string;
  created: string;
}

interface Activity {
  module: string;
  txHash: string;
  created: string;
  count: string;
  kind: "Saved" | "InterestCollected" | "Withdrawn";
  amount: string;
  balance: string;
}

interface Where {
  created_gte: string;
  created_lte: string;
}

const at = (iso: string): string => `${Date.parse(iso) / 1000}`;
const hash = (digit: string): string => `0x${digit.repeat(64)}`;

const received = ({
  txHash,
  on,
  amount,
  balance,
}: {
  txHash: string;
  on: string;
  amount: bigint;
  balance: bigint;
}): Transfer => ({
  txHash,
  created: at(on),
  from: PAYER,
  to: WALLET,
  amount: `${amount}`,
  balanceFrom: "0",
  balanceTo: `${balance}`,
});

const sent = ({ balance, ...rest }: Parameters<typeof received>[0]): Transfer => ({
  ...received({ balance: 0n, ...rest }),
  from: WALLET,
  to: PAYER,
  balanceFrom: `${balance}`,
  balanceTo: `${rest.amount}`,
});

const referenceOf = (
  { txHash, from, to, amount, created }: Transfer,
  reference: string,
): Reference => ({ txHash, from, to, amount, created, reference });

describe("SyncWalletService", () => {
  let transfers: Transfer[] = [];
  let references: Reference[] = [];
  let activities: Activity[] = [];
  let requests: Where[] = [];
  let queries: string[] = [];
  let onRequest: (() => Promise<void>) | undefined;
  let partialError = false;
  let status = 200;
  let pageSize = 500;
  let bankRelationId: string;
  let organizationId: string;

  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { query } = (await request.json()) as { query: string };

      const read = (name: string) => query.match(new RegExp(`${name}: "(\\d+)"`))?.[1];

      const where = {
        created_gte: read("created_gte") ?? "0",
        created_lte: read("created_lte") ?? "0",
      };
      const after = read("after");

      requests.push(where);
      queries.push(query);
      const hook = onRequest;
      onRequest = undefined;
      await hook?.();

      const source = query.includes("eRC20Balances")
        ? transfers
        : query.includes("savingsActivitys")
          ? activities
          : references;

      const rows = source.filter(
        ({ created }) =>
          BigInt(created) >= BigInt(where.created_gte) &&
          BigInt(created) <= BigInt(where.created_lte),
      );

      const start = Number(after ?? 0);
      const end = start + pageSize;

      return Response.json(
        {
          ...(partialError && { errors: [{ message: "incomplete query" }] }),
          data: {
            page: {
              items: rows.slice(start, end),
              pageInfo: { hasNextPage: end < rows.length, endCursor: `${end}` },
            },
          },
        },
        { status },
      );
    },
  });

  const service = (args: Partial<SyncWalletServiceArgs> = {}): SyncWalletService =>
    SyncWalletService.create({
      db: db as unknown as SyncWalletServiceArgs["db"],
      userId: TEST_USER_ID,
      bankRelationId: bankRelationId as SyncWalletServiceArgs["bankRelationId"],
      indexerUrl: server.url.href,
      ...args,
    });

  const enableReconciliation = async (id: string) => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT auth.set_current_user_id(${TEST_USER_ID})`);
      await tx.update(bankRelations).set({ autoReconcile: true }).where(eq(bankRelations.id, id));
    });
  };

  const sync = async () => {
    const result = await service().sync({});
    if (result.status === "error") throw result.err;
    return result.result.movements;
  };

  const loadMovements = async () =>
    await db
      .select()
      .from(movements)
      .where(eq(movements.bankRelationId, bankRelationId))
      .orderBy(movements.bookedOn, movements.amount);

  const expectError = async (message: string, args: Partial<SyncWalletServiceArgs> = {}) => {
    const result = await service(args).sync({});
    if (result.status !== "error") throw new Error("Expected an error");
    expect(`${result.err}`).toContain(message);
    expect(await loadMovements()).toHaveLength(0);
  };

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    setSystemTime();
    await server.stop(true);
    await resetDb(db);
    await client.close();
  });

  beforeEach(async () => {
    setSystemTime(new Date("2026-10-20T12:00:00Z"));
    transfers = [];
    references = [];
    activities = [];
    requests = [];
    queries = [];
    onRequest = undefined;
    partialError = false;
    status = 200;
    pageSize = 500;

    organizationId = await createOrganization(db, TEST_USER_ID);

    const [row] = await db
      .insert(bankRelations)
      .values({
        organizationId,
        name: "Wallet",
        walletAddress: WALLET,
        walletChainId: 1,
        currency: "ZCHF",
        accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
      })
      .returning();
    assertNonNullish(row);
    bankRelationId = row.id;
  });

  test("imports the transfers with their sign, date, counterparty and reference", async () => {
    const incoming = received({
      txHash: hash("a"),
      on: "2026-10-05T23:30:00Z",
      amount: 100n * ZCHF,
      balance: 150n * ZCHF,
    });
    transfers = [
      incoming,
      sent({
        txHash: hash("b"),
        on: "2026-10-06T08:00:00Z",
        amount: 30n * ZCHF,
        balance: 120n * ZCHF,
      }),
    ];
    references = [referenceOf(incoming, REFERENCE)];

    expect(await sync()).toEqual({ inserted: 2, existing: 0, reconciled: 0 });

    expect(queries[0]).toContain('chainId: 1, token: "0xb58e61c3098d85632df34eecfb899a1ed80921cb"');
    expect(queries[1]).toContain('chainId: 1, targetChain: "0"');
    for (const query of queries) {
      expect(query).toContain(`OR: [{from: "${WALLET}"}, {to: "${WALLET}"}]`);
      expect(query).toContain('orderBy: "count", orderDirection: "asc"');
    }
    const [first, second] = await loadMovements();
    expect(first).toMatchObject({
      amount: 100n * ZCHF,
      currency: "ZCHF",
      bookedOn: new Date("2026-10-05"),
      bankReference: hash("a"),
      walletEvent: "transfer",
      counterpartyName: PAYER,
      creditorReference: REFERENCE,
    });
    expect(second).toMatchObject({ amount: -30n * ZCHF, creditorReference: null });

    const [statement] = await db
      .select()
      .from(statements)
      .where(eq(statements.bankRelationId, bankRelationId));
    expect(statement).toMatchObject({
      openingBalance: 50n * ZCHF,
      closingBalance: 120n * ZCHF,
      startOn: new Date("2026-10-05"),
      endOn: new Date("2026-10-06"),
    });
  });

  test("starts at the current year by default and at startOn otherwise", async () => {
    await service().sync({});
    await service().sync({ startOn: new Date("2026-07-01") });

    expect(requests.map(({ created_gte }) => created_gte)).toEqual([
      at("2026-01-01T00:00:00Z"),
      at("2026-01-01T00:00:00Z"),
      at("2026-07-01T00:00:00Z"),
      at("2026-07-01T00:00:00Z"),
    ]);
  });

  test("keeps the first start date across New Year before the first transfer is final", async () => {
    setSystemTime(new Date("2026-12-31T23:55:00Z"));
    transfers = [
      received({ txHash: hash("a"), on: "2026-12-31T23:50:00Z", amount: 1n, balance: 1n }),
    ];
    expect((await sync()).inserted).toBe(0);

    setSystemTime(new Date("2027-01-01T00:25:00Z"));
    expect((await sync()).inserted).toBe(1);
    expect(requests.at(-1)?.created_gte).toBe(at("2026-01-01T00:00:00Z"));
  });

  test("keeps the chosen starting date when the first sync is empty", async () => {
    await service().sync({ startOn: new Date("2025-07-01") });
    await sync();
    expect(requests.at(-1)?.created_gte).toBe(at("2025-07-01T00:00:00Z"));
  });

  test("rejects a changed wallet while waiting for the indexer", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 1n, balance: 1n }),
    ];
    onRequest = async () => {
      await db
        .update(bankRelations)
        .set({ walletAddress: PAYER })
        .where(eq(bankRelations.id, bankRelationId));
    };

    await expectError("changed during sync");
  });

  test("rejects an obsolete scheduled sync before any network requests", async () => {
    await expectError("no longer enabled", { scheduled: true });
    expect(requests).toHaveLength(0);
  });

  test("rejects a scheduled sync disabled while the indexer responds", async () => {
    await enableReconciliation(bankRelationId);
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 1n, balance: 1n }),
    ];
    onRequest = async () => {
      await db
        .update(bankRelations)
        .set({ autoReconcile: false })
        .where(eq(bankRelations.id, bankRelationId));
    };

    await expectError("changed during sync", { scheduled: true });
  });

  test("serializes concurrent imports from the same start date", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 1n, balance: 1n }),
    ];

    const results = await Promise.all([sync(), sync()]);
    expect(results.map(({ inserted }) => inserted).toSorted()).toEqual([0, 1]);
    expect(await loadMovements()).toHaveLength(1);
    expect(
      await db.select().from(statements).where(eq(statements.bankRelationId, bankRelationId)),
    ).toHaveLength(1);
  });

  test("only imports what is new when synced again", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
    ];
    await sync();

    transfers.push(
      received({ txHash: hash("b"), on: "2026-10-05T11:00:00Z", amount: 7n, balance: 12n }),
    );

    expect(await sync()).toEqual({ inserted: 1, existing: 1, reconciled: 0 });
    expect(await sync()).toEqual({ inserted: 0, existing: 2, reconciled: 0 });
    expect((await loadMovements()).map(({ amount }) => amount)).toEqual([5n, 7n]);
  });

  test("leaves the transfers of the last 30 minutes to the next sync", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-20T11:45:00Z", amount: 5n, balance: 5n }),
    ];
    expect(await sync()).toEqual({ inserted: 0, existing: 0, reconciled: 0 });

    setSystemTime(new Date("2026-10-20T12:16:00Z"));
    expect(await sync()).toEqual({ inserted: 1, existing: 0, reconciled: 0 });
  });

  test("follows the pages of the indexer", async () => {
    pageSize = 2;
    transfers = Array.from({ length: 5 }, (_, index) =>
      received({
        txHash: hash(`${index}`),
        on: `2026-10-0${index + 1}T10:00:00Z`,
        amount: 1n,
        balance: BigInt(index + 1),
      }),
    );

    expect(await sync()).toEqual({ inserted: 5, existing: 0, reconciled: 0 });
  });

  test("imports and deduplicates a large history as a single statement", async () => {
    transfers = Array.from({ length: 6000 }, (_, index) =>
      received({
        txHash: `0x${index.toString(16).padStart(64, "0")}`,
        on: "2026-10-05T10:00:00Z",
        amount: 1n,
        balance: BigInt(index + 1),
      }),
    );

    expect((await sync()).inserted).toBe(6000);
    expect((await sync()).existing).toBe(6000);
    expect(
      await db.select().from(statements).where(eq(statements.bankRelationId, bankRelationId)),
    ).toHaveLength(1);
  }, 30000);

  test("does not assign an ambiguous reference between identical transfers", async () => {
    const first = received({
      txHash: hash("a"),
      on: "2026-10-05T10:00:00Z",
      amount: 5n,
      balance: 5n,
    });
    transfers = [first, { ...first, balanceTo: "10" }];
    references = [referenceOf(first, REFERENCE)];

    expect((await sync()).inserted).toBe(2);
    expect((await loadMovements()).map(({ creditorReference }) => creditorReference)).toEqual([
      null,
      null,
    ]);
  });

  test("normalizes transaction hashes and permits mint transfers from the zero address", async () => {
    const first = received({
      txHash: hash("A"),
      on: "2026-10-05T10:00:00Z",
      amount: 5n,
      balance: 5n,
    });
    transfers = [{ ...first, from: `0x${"0".repeat(40)}`, to: WALLET.toUpperCase() }];

    expect((await sync()).inserted).toBe(1);
    expect((await loadMovements())[0]).toMatchObject({ bankReference: hash("a"), amount: 5n });
  });

  test("keeps identical transfers of a transaction apart, each with its reference", async () => {
    const first = received({
      txHash: hash("a"),
      on: "2026-10-05T10:00:00Z",
      amount: 5n,
      balance: 5n,
    });
    transfers = [first, { ...first, balanceTo: "10" }];
    references = [referenceOf(first, "one"), referenceOf(first, "two")];

    expect(await sync()).toEqual({ inserted: 2, existing: 0, reconciled: 0 });
    expect(
      (await loadMovements()).map(({ creditorReference }) => creditorReference).toSorted(),
    ).toEqual(["one", "two"]);
  });

  test("leaves out transfers of nothing and to oneself", async () => {
    const transfer = received({
      txHash: hash("a"),
      on: "2026-10-05T10:00:00Z",
      amount: 0n,
      balance: 5n,
    });
    transfers = [
      transfer,
      { ...transfer, txHash: hash("b"), from: WALLET, amount: "3", balanceFrom: "2" },
    ];

    expect(await sync()).toEqual({ inserted: 0, existing: 0, reconciled: 0 });
  });

  test("removes control characters from a reference and shortens it", async () => {
    const transfer = received({
      txHash: hash("a"),
      on: "2026-10-05T10:00:00Z",
      amount: 5n,
      balance: 5n,
    });
    transfers = [transfer];
    references = [referenceOf(transfer, `\u0000\u202e ${"x".repeat(300)}`)];

    await sync();

    expect((await loadMovements())[0]?.creditorReference).toBe("x".repeat(140));
  });

  test("imports nothing when a transfer is missing", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
      received({ txHash: hash("c"), on: "2026-10-07T10:00:00Z", amount: 5n, balance: 20n }),
    ];

    await expectError("do not add up");
  });

  test("rejects intermediate gaps even when the final balance agrees", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
      received({ txHash: hash("b"), on: "2026-10-06T10:00:00Z", amount: 5n, balance: 12n }),
      received({ txHash: hash("c"), on: "2026-10-07T10:00:00Z", amount: 5n, balance: 15n }),
    ];
    await expectError("do not add up");
  });

  test("imports nothing after a gap since the last sync", async () => {
    transfers = [
      received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
    ];
    await sync();
    transfers.push(
      received({ txHash: hash("c"), on: "2026-10-07T10:00:00Z", amount: 5n, balance: 20n }),
    );

    expect((await service().sync({})).status).toBe("error");
    expect(await loadMovements()).toHaveLength(1);
  });

  test("refuses to sync without indexer", async () => {
    await expectError("not enabled", { indexerUrl: undefined });
    expect(requests).toHaveLength(0);
  });

  test("refuses to sync a bank account", async () => {
    const id = await createBankRelation(db, organizationId);

    await expectError("Only a wallet in ZCHF", {
      bankRelationId: id as SyncWalletServiceArgs["bankRelationId"],
    });
    expect(requests).toHaveLength(0);
  });

  describe("autoReconcile", () => {
    let clientId: string;
    let consoleError: ReturnType<typeof spyOn>;

    const openInvoice = async ({
      currency = "CHF",
      unitPrice = 125000n,
    }: { currency?: string; unitPrice?: bigint } = {}) => {
      const invoiceId = await createDraftInvoice(db, { organizationId, clientId });
      await db.update(invoices).set({ currency }).where(eq(invoices.id, invoiceId));
      await createLine(db, invoiceId, "Item line", { unitPrice });

      const result = await OpenInvoiceService.create({
        db: db as unknown as InvoiceServiceArgs["db"],
        userId: TEST_USER_ID,
        invoiceId: invoiceId as InvoiceServiceArgs["invoiceId"],
      }).open();
      if (result.status === "error") throw result.err;

      return await loadInvoice(invoiceId);
    };

    const loadInvoice = async (invoiceId: string) => {
      const [row] = await db.select().from(invoices).where(eq(invoices.id, invoiceId));
      assertNonNullish(row?.paymentReference);
      return { ...row, paymentReference: row.paymentReference };
    };

    const pay = (amounts: bigint[], reference: string) => {
      let balance = 0n;
      transfers = amounts.map((amount, index) => {
        balance += amount;
        return received({
          txHash: hash(`${index + 1}`),
          on: `2026-10-0${index + 1}T10:00:00Z`,
          amount,
          balance,
        });
      });
      references = transfers.map((transfer) => referenceOf(transfer, reference));
    };

    const statuses = async () => (await loadMovements()).map(({ status }) => status);

    beforeEach(async () => {
      consoleError = spyOn(console, "error").mockImplementation(() => {});
      clientId = await createClient(db, organizationId);
      await db.insert(periods).values({
        organizationId,
        startOn: new Date("2026-01-01"),
        endOn: new Date("2026-12-31"),
      });
      await enableReconciliation(bankRelationId);
    });

    afterEach(() => {
      consoleError.mockRestore();
    });

    test("books an exact payment and marks the invoice paid", async () => {
      const { id, paymentReference } = await openInvoice();
      pay([1250n * ZCHF], paymentReference);

      expect(await sync()).toEqual({ inserted: 1, existing: 0, reconciled: 1 });
      expect((await loadInvoice(id)).status).toBe(InvoiceStatus.PAID);
      expect(await statuses()).toEqual([BankMovementStatus.RECONCILED]);

      const [bank] = await db.select().from(postings).where(eq(postings.currency, "ZCHF"));
      expect(bank).toMatchObject({ debit: 1250n * ZCHF, exchangeRate: 1 });
    });

    test("books an exact payment of an invoice in ZCHF", async () => {
      const { id, paymentReference } = await openInvoice({
        currency: "ZCHF",
        unitPrice: 1250n * ZCHF,
      });
      pay([1250n * ZCHF], paymentReference);

      expect((await sync()).reconciled).toBe(1);
      expect((await loadInvoice(id)).status).toBe(InvoiceStatus.PAID);
    });

    test.each([
      ["a partial payment", 1000n * ZCHF],
      ["an overpayment", 1251n * ZCHF],
      ["a payment off by less than a cent", 1250n * ZCHF + 1n],
    ])("leaves %s to the user", async (_, amount) => {
      const { id, paymentReference } = await openInvoice();
      pay([amount], paymentReference);

      expect(await sync()).toEqual({ inserted: 1, existing: 0, reconciled: 0 });
      expect((await loadInvoice(id)).status).toBe(InvoiceStatus.OPEN);
      expect(await statuses()).toEqual([BankMovementStatus.UNRECONCILED]);
    });

    test("books an invoice paid twice only once, also when synced again", async () => {
      const { paymentReference } = await openInvoice();
      pay([1250n * ZCHF, 1250n * ZCHF], paymentReference);

      expect((await sync()).reconciled).toBe(1);
      expect((await sync()).reconciled).toBe(0);
      expect(await statuses()).toEqual([
        BankMovementStatus.RECONCILED,
        BankMovementStatus.UNRECONCILED,
      ]);
    });

    test("leaves a payment without a known reference to the user", async () => {
      await openInvoice();
      pay([1250n * ZCHF], "Invoice 42");

      expect((await sync()).reconciled).toBe(0);
    });

    test("imports a payment dated outside of the periods without booking it", async () => {
      const { id, paymentReference } = await openInvoice();
      await db
        .update(periods)
        .set({ endOn: new Date("2026-09-30") })
        .where(eq(periods.organizationId, organizationId));
      pay([1250n * ZCHF], paymentReference);

      expect(await sync()).toEqual({ inserted: 1, existing: 0, reconciled: 0 });
      expect((await loadInvoice(id)).status).toBe(InvoiceStatus.OPEN);
      expect(consoleError).toHaveBeenCalled();
    });

    test("books nothing when the base currency is not CHF", async () => {
      await db
        .update(accountingSettings)
        .set({ baseCurrency: "EUR" })
        .where(eq(accountingSettings.organizationId, organizationId));
      const { paymentReference } = await openInvoice({ currency: "EUR" });
      pay([1250n * ZCHF], paymentReference);

      expect((await sync()).reconciled).toBe(0);
    });

    describe("transfers between wallets of the organization", () => {
      const accounts = DbSchema.Ledger.Accounts.AccountsSchema;

      const createOtherWallet = async ({ sameAccount }: { sameAccount: boolean }) => {
        const [wallet] = await db
          .select()
          .from(bankRelations)
          .where(eq(bankRelations.id, bankRelationId));
        assertNonNullish(wallet);

        const assets = await db
          .select()
          .from(accounts)
          .where(eq(accounts.organizationId, organizationId));
        const parentIds = new Set(assets.map(({ parentId }) => parentId));
        const other = assets.find(
          ({ id, type }) =>
            type === AccountType.ASSET && !parentIds.has(id) && id !== wallet.accountId,
        );
        assertNonNullish(other);

        const [row] = await db
          .insert(bankRelations)
          .values({
            organizationId,
            name: "Other wallet",
            walletAddress: PAYER,
            walletChainId: 1,
            currency: "ZCHF",
            accountId: sameAccount ? wallet.accountId : other.id,
          })
          .returning();
        assertNonNullish(row);

        return { otherId: row.id, accountId: wallet.accountId, otherAccountId: row.accountId };
      };

      const syncBoth = async ({ otherId }: { otherId: string }) => {
        transfers = [
          sent({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 30n * ZCHF, balance: 0n }),
        ];
        const other = await service({
          bankRelationId: otherId as SyncWalletServiceArgs["bankRelationId"],
        }).sync({});
        if (other.status === "error") throw other.err;

        return await sync();
      };

      const statusesOf = async (id: string) =>
        (await db.select().from(movements).where(eq(movements.bankRelationId, id))).map(
          ({ status }) => status,
        );

      test("books one entry from the ledger account of one wallet to the other", async () => {
        const { otherId, accountId, otherAccountId } = await createOtherWallet({
          sameAccount: false,
        });
        await enableReconciliation(otherId);

        expect((await syncBoth({ otherId })).reconciled).toBe(1);
        expect(await statuses()).toEqual([BankMovementStatus.RECONCILED]);
        expect(await statusesOf(otherId)).toEqual([BankMovementStatus.RECONCILED]);

        const rows = await db
          .select()
          .from(postings)
          .where(inArray(postings.accountId, [accountId, otherAccountId]));
        expect(rows).toHaveLength(2);
        expect(rows.find(({ debit }) => debit > 0n)).toMatchObject({
          accountId: otherAccountId,
          debit: 30n * ZCHF,
        });
        expect(rows.find(({ credit }) => credit > 0n)?.accountId).toBe(accountId);
      });

      test("books nothing for wallets on the same ledger account and sets both aside", async () => {
        const { otherId } = await createOtherWallet({ sameAccount: true });
        await enableReconciliation(otherId);

        expect((await syncBoth({ otherId })).reconciled).toBe(1);
        expect(await statuses()).toEqual([BankMovementStatus.IGNORED]);
        expect(await statusesOf(otherId)).toEqual([BankMovementStatus.IGNORED]);
      });

      test("does not book transfers to a wallet without consent", async () => {
        const { otherId } = await createOtherWallet({ sameAccount: false });

        expect((await syncBoth({ otherId })).reconciled).toBe(0);
        expect(await statuses()).toEqual([BankMovementStatus.UNRECONCILED]);
        expect(await statusesOf(otherId)).toEqual([BankMovementStatus.UNRECONCILED]);
      });

      test("waits for the other wallet to import the transfer", async () => {
        const { otherId } = await createOtherWallet({ sameAccount: false });
        await enableReconciliation(otherId);
        transfers = [
          sent({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 30n * ZCHF, balance: 0n }),
        ];

        expect((await sync()).reconciled).toBe(0);
        expect(await statuses()).toEqual([BankMovementStatus.UNRECONCILED]);
      });
    });

    test("books nothing when it is not enabled", async () => {
      await db
        .update(bankRelations)
        .set({ autoReconcile: false })
        .where(eq(bankRelations.id, bankRelationId));
      const { paymentReference } = await openInvoice();
      pay([1250n * ZCHF], paymentReference);

      expect((await sync()).reconciled).toBe(0);
    });
  });

  describe("savings", () => {
    let savingsId: string;
    let count = 0;

    const activity = ({
      kind,
      on,
      amount,
      balance,
      txHash,
    }: Pick<Activity, "kind" | "txHash"> & { on: string; amount: bigint; balance: bigint }) => ({
      module: SAVINGS_V2,
      txHash,
      created: at(on),
      count: `${++count}`,
      kind,
      amount: `${amount}`,
      balance: `${balance}`,
    });

    const syncSavings = async () => {
      const result = await service({
        bankRelationId: savingsId as SyncWalletServiceArgs["bankRelationId"],
      }).sync({});
      if (result.status === "error") throw result.err;
      return result.result.movements;
    };

    const loadSavings = async () =>
      await db
        .select()
        .from(movements)
        .where(eq(movements.bankRelationId, savingsId))
        .orderBy(movements.bookedOn, movements.amount);

    beforeEach(async () => {
      count = 0;

      const assets = await db
        .select()
        .from(DbSchema.Ledger.Accounts.AccountsSchema)
        .where(eq(DbSchema.Ledger.Accounts.AccountsSchema.organizationId, organizationId));
      const parentIds = new Set(assets.map(({ parentId }) => parentId));
      const [, account] = assets.filter(
        ({ id, type }) => type === AccountType.ASSET && !parentIds.has(id),
      );
      assertNonNullish(account);

      const [row] = await db
        .insert(bankRelations)
        .values({
          organizationId,
          name: "Savings",
          walletAddress: WALLET,
          walletChainId: 1,
          walletSavings: true,
          currency: "ZCHF",
          accountId: account.id,
        })
        .returning();
      assertNonNullish(row);
      savingsId = row.id;
      await enableReconciliation(savingsId);
      await enableReconciliation(bankRelationId);

      await db.insert(periods).values({
        organizationId,
        startOn: new Date("2026-01-01"),
        endOn: new Date("2026-12-31"),
      });
    });

    test("imports deposits and interest as money in, withdrawals as money out", async () => {
      activities = [
        activity({
          kind: "Saved",
          txHash: hash("a"),
          on: "2026-03-01T10:00:00Z",
          amount: 100n,
          balance: 100n,
        }),
        activity({
          kind: "InterestCollected",
          txHash: hash("b"),
          on: "2026-06-01T10:00:00Z",
          amount: 3n,
          balance: 103n,
        }),
        activity({
          kind: "Withdrawn",
          txHash: hash("b"),
          on: "2026-06-01T10:00:00Z",
          amount: 40n,
          balance: 63n,
        }),
      ];

      expect(await syncSavings()).toEqual({ inserted: 3, existing: 0, reconciled: 0 });
      expect(queries[0]).toContain(`chainId: 1, account: "${WALLET}"`);
      expect((await loadSavings()).map(({ walletEvent }) => walletEvent)).toEqual([
        "Saved",
        "Withdrawn",
        "InterestCollected",
      ]);
      expect((await loadSavings()).map(({ amount, description }) => [amount, description])).toEqual(
        [
          [100n, "Frankencoin Savings: deposit"],
          [-40n, "Frankencoin Savings: withdrawal"],
          [3n, "Frankencoin Savings: interest"],
        ],
      );

      const [statement] = await db
        .select()
        .from(statements)
        .where(eq(statements.bankRelationId, savingsId));
      expect(statement).toMatchObject({ openingBalance: 0n, closingBalance: 63n });
    });

    test("starts with what was saved before the current year", async () => {
      activities = [
        activity({
          kind: "Saved",
          txHash: hash("a"),
          on: "2025-03-01T10:00:00Z",
          amount: 100n,
          balance: 100n,
        }),
        activity({
          kind: "InterestCollected",
          txHash: hash("b"),
          on: "2026-06-01T10:00:00Z",
          amount: 3n,
          balance: 103n,
        }),
      ];

      expect((await syncSavings()).inserted).toBe(1);

      const [statement] = await db
        .select()
        .from(statements)
        .where(eq(statements.bankRelationId, savingsId));
      expect(statement).toMatchObject({ openingBalance: 100n, closingBalance: 103n });
    });

    test("books a deposit from the ledger account of the wallet to the one of the savings", async () => {
      transfers = [
        {
          ...sent({ txHash: hash("a"), on: "2026-03-01T10:00:00Z", amount: 100n, balance: 0n }),
          to: SAVINGS_V2,
        },
      ];
      await sync();
      activities = [
        activity({
          kind: "Saved",
          txHash: hash("a"),
          on: "2026-03-01T10:00:00Z",
          amount: 100n,
          balance: 100n,
        }),
        activity({
          kind: "InterestCollected",
          txHash: hash("b"),
          on: "2026-06-01T10:00:00Z",
          amount: 3n,
          balance: 103n,
        }),
      ];

      expect((await syncSavings()).reconciled).toBe(1);
      expect((await loadMovements()).map(({ status }) => status)).toEqual([
        BankMovementStatus.RECONCILED,
      ]);
      expect((await loadSavings()).map(({ status }) => status)).toEqual([
        BankMovementStatus.RECONCILED,
        BankMovementStatus.UNRECONCILED,
      ]);
    });

    test("does not pair an unrelated transfer of the same amount with a savings deposit", async () => {
      const payment = { txHash: hash("a"), on: "2026-03-01T10:00:00Z", amount: 100n };
      transfers = [sent({ ...payment, balance: 0n })];
      await sync();
      activities = [activity({ ...payment, kind: "Saved", balance: 100n })];

      expect((await syncSavings()).reconciled).toBe(0);
      expect((await loadMovements())[0]?.status).toBe(BankMovementStatus.UNRECONCILED);
      expect((await loadSavings())[0]?.status).toBe(BankMovementStatus.UNRECONCILED);
    });

    test("imports nothing when an activity is missing", async () => {
      activities = [
        activity({
          kind: "Saved",
          txHash: hash("a"),
          on: "2026-03-01T10:00:00Z",
          amount: 100n,
          balance: 100n,
        }),
        activity({
          kind: "Withdrawn",
          txHash: hash("c"),
          on: "2026-07-01T10:00:00Z",
          amount: 10n,
          balance: 93n,
        }),
      ];

      const result = await service({
        bankRelationId: savingsId as SyncWalletServiceArgs["bankRelationId"],
      }).sync({});

      expect(result.status).toBe("error");
      expect(await loadSavings()).toHaveLength(0);
    });
  });

  describe("indexer errors", () => {
    let consoleError: ReturnType<typeof spyOn>;

    beforeEach(() => {
      consoleError = spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      consoleError.mockRestore();
    });

    test("imports nothing when the indexer fails", async () => {
      status = 503;
      await expectError("cannot be reached");
    });

    test("rejects partial GraphQL results with errors even with HTTP 200", async () => {
      partialError = true;
      transfers = [
        received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
      ];
      await expectError("unexpected answer");
      expect(consoleError).toHaveBeenCalled();
    });

    test("rejects a transfer that does not involve this wallet", async () => {
      transfers = [
        {
          ...received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
          to: SAVINGS_V2,
        },
      ];
      await expectError("unexpected answer");
      expect(consoleError).toHaveBeenCalled();
    });

    test("imports nothing when the indexer gives an unexpected answer", async () => {
      transfers = [
        {
          ...received({ txHash: hash("a"), on: "2026-10-05T10:00:00Z", amount: 5n, balance: 5n }),
          amount: "-5",
        },
      ];
      await expectError("unexpected answer");
      expect(consoleError).toHaveBeenCalled();
    });
  });
});
