import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { type DbInstance, openDb } from "@usenullish/nullish-db";
import type { TriggerJobs } from "@usenullish/nullish-schema/jobs";
import {
  AccountType,
  DbSchema,
  type PostgresDbInstance,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import { and, eq } from "drizzle-orm";
import { McpHandler } from "../../../src/api/mcp/mcp";
import { TestStorage } from "../resources/_test-workers";
import {
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
  TEST_USER_ID,
} from "../../../../engine/tests/_test-utils";

interface ToolCallResponse<T> {
  result: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: { result: T };
  };
}

const periods = DbSchema.Ledger.Periods.PeriodsSchema;
const postings = DbSchema.Ledger.Journal.PostingsSchema;
const systemAccounts = DbSchema.Ledger.SystemAccounts.SystemAccountsSchema;

const LIST_QUERY = { limit: 50, offset: 0, sort: "bookedOn", direction: "asc" };

const PDF = Buffer.from("%PDF-1.7 hotel invoice").toString("base64");

// The loop an agent follows to book the expenses of a credit card.
describe("MCP: credit card expenses", () => {
  let instance: DbInstance;
  let db: PostgresDbInstance;
  let organizationId: string;
  let liabilityAccountId: string;
  let expenseAccountId: string;

  const storage = new TestStorage();

  const callTool = async <T>(name: string, args: Record<string, unknown>) => {
    const app = new Hono();

    app.post("/mcp", async (context) => {
      const result = await McpHandler.create({
        db,
        userId: TEST_USER_ID,
        jobs: {} as TriggerJobs,
        storage,
        readOnly: false,
      }).handleRequest({ context, __useJsonResponseForTest__: true });

      if (result.status === "error") {
        throw result.err;
      }

      return result.result ?? context.body(null, 204);
    });

    const response = await app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });

    const {
      result: { isError, content, structuredContent },
    } = (await response.json()) as ToolCallResponse<T>;

    return { isError: isError === true, text: content[0]?.text, result: structuredContent?.result };
  };

  beforeAll(async () => {
    const opened = await openDb();

    if (opened.status === "error") {
      throw opened.err;
    }

    instance = opened.result;
    db = instance.connection;

    await resetDb(db);
    await seedUsers(db);

    organizationId = await createOrganization(db, TEST_USER_ID);
    liabilityAccountId = await leafAccountId(db, organizationId, AccountType.LIABILITY);
    expenseAccountId = await leafAccountId(db, organizationId, AccountType.EXPENSE);

    await db.insert(periods).values({
      organizationId,
      startOn: new Date("2026-01-01"),
      endOn: new Date("2026-12-31"),
    });
  });

  afterAll(async () => {
    await resetDb(db);
    await instance.close();
  });

  test("creates a card, imports its transactions, enters the invoice of one and settles it", async () => {
    // 1. The card, on a liability account.
    const created = await callTool<{ bankRelation: { id: string; cardLast4: string } }>(
      "create_bank_relation",
      {
        organizationId,
        values: {
          name: "ether.fi Cash",
          cardLast4: "4242",
          currency: "CHF",
          accountId: liabilityAccountId,
        },
      },
    );
    expect(created.isError).toBe(false);
    expect(created.result?.bankRelation.cardLast4).toBe("4242");
    const cardId = created.result?.bankRelation.id ?? "";

    // 2. Its transactions, first checked, then imported.
    const values = {
      source: {
        type: "transactions",
        transactions: [
          {
            bookedOn: { __date__: "2026-11-03" },
            amount: "-114.00",
            description: "Hotel Example Berlin",
            reference: "tx-1",
            foreignAmount: "120.00",
            foreignCurrency: "EUR",
          },
          { bookedOn: { __date__: "2026-11-04" }, amount: "-58.40", description: "SBB Mobile" },
        ],
      },
    };

    const checked = await callTool<{ transactions: { inserted: number } }>(
      "import_card_transactions",
      { id: cardId, values: { ...values, dryRun: true } },
    );
    expect(checked.result?.transactions.inserted).toBe(2);

    const imported = await callTool<{
      dryRun: boolean;
      transactions: { inserted: number; existing: number };
      closingBalance: { __bigint__: string };
    }>("import_card_transactions", { id: cardId, values });
    expect(imported.isError).toBe(false);
    expect(imported.result).toMatchObject({
      dryRun: false,
      transactions: { inserted: 2, existing: 0 },
      closingBalance: { __bigint__: "-17240" },
    });

    // 3. The movements which miss a receipt.
    const listMissing = () =>
      callTool<{ data: { id: string; counterpartyName: string; status: string }[] }>(
        "list_bank_movements",
        { bankRelationId: cardId, query: LIST_QUERY, filters: { documents: "without" } },
      );

    const missing = await listMissing();
    expect(missing.result?.data.map(({ counterpartyName }) => counterpartyName)).toEqual([
      "Hotel Example Berlin",
      "SBB Mobile",
    ]);
    const hotelId = missing.result?.data[0]?.id ?? "";

    // 4. The invoice of the hotel, in euros: entered as a purchase already paid, with its file.
    const [creditor] = await db
      .select({ accountId: systemAccounts.accountId })
      .from(systemAccounts)
      .where(
        and(
          eq(systemAccounts.organizationId, organizationId),
          eq(systemAccounts.purpose, SystemAccountPurpose.CREDITOR),
        ),
      );
    const clearingAccountId = creditor?.accountId ?? "";

    const purchase = await callTool<{
      purchase: { id: string; journalEntryId: string };
      files: { id: string; fileName: string; size: number }[];
    }>("create_purchase", {
      organizationId,
      values: {
        supplier: "Hotel Example Berlin",
        issuedOn: { __date__: "2026-11-02" },
        paid: true,
        amount: { __bigint__: "12000" },
        currency: "EUR",
        exchangeRate: 0.95,
        expenseAccountId,
        clearingAccountId,
        file: {
          fileName: "hotel.pdf",
          contentType: "application/pdf",
          content: PDF,
        },
      },
    });
    expect(purchase.isError).toBe(false);
    expect(purchase.result?.files).toMatchObject([{ fileName: "hotel.pdf", size: 22 }]);
    const purchaseId = purchase.result?.purchase.id ?? "";

    // 5. Its payment is the transaction of the card: the movement is booked against the purchase.
    const candidates = await callTool<{ data: { movement: { id: string } }[] }>(
      "list_movement_matches",
      { organizationId, id: purchaseId },
    );
    expect(candidates.result?.data.map(({ movement }) => movement.id)).toEqual([hotelId]);

    const reconciled = await callTool<{ bankMovement: { status: string } }>(
      "reconcile_bank_movement",
      {
        id: hotelId,
        values: { type: "purchases", purchases: [{ purchaseId, amount: { __bigint__: "12000" } }] },
      },
    );
    expect(reconciled.isError).toBe(false);
    expect(reconciled.result?.bankMovement.status).toBe("reconciled");

    expect(
      (await listMissing()).result?.data.map(({ counterpartyName }) => counterpartyName),
    ).toEqual(["SBB Mobile"]);

    // The expense once, in euros, and what the card owes in francs.
    const booked = await db
      .select({
        accountId: postings.accountId,
        debit: postings.debit,
        credit: postings.credit,
        currency: postings.currency,
      })
      .from(postings)
      .where(eq(postings.organizationId, organizationId));

    const balance = (accountId: string, currency: string) =>
      booked
        .filter((posting) => posting.accountId === accountId && posting.currency === currency)
        .reduce((sum, { debit, credit }) => sum + debit - credit, 0n);

    expect(balance(expenseAccountId, "EUR")).toBe(12000n);
    expect(balance(clearingAccountId, "EUR")).toBe(0n);
    expect(balance(liabilityAccountId, "CHF")).toBe(-11400n);

    // The invoice stays with the booking of the purchase.
    const files = await callTool<{ data: { id: string; fileName: string }[] }>(
      "list_journal_entry_files",
      { journalEntryId: purchase.result?.purchase.journalEntryId },
    );
    expect(files.result?.data).toMatchObject([{ fileName: "hotel.pdf" }]);

    const read = await callTool<{
      content: string;
      file: { contentType: string };
    }>("get_journal_entry_file", {
      journalEntryId: purchase.result?.purchase.journalEntryId,
      id: files.result?.data[0]?.id,
    });
    expect(read.result?.content).toBe(PDF);
    expect(read.result?.file.contentType).toBe("application/pdf");
  });

  test("refuses a card on an asset account", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const created = await callTool("create_bank_relation", {
        organizationId,
        values: {
          name: "Visa",
          cardLast4: "1111",
          currency: "CHF",
          accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
        },
      });

      expect(created.isError).toBe(true);
      expect(created.text).toContain("is not a liability account");
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test("refuses a file which is not a receipt", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const attached = await callTool("attach_journal_entry_file", {
        journalEntryId: crypto.randomUUID(),
        values: {
          fileName: "page.pdf",
          contentType: "application/pdf",
          content: Buffer.from("<html></html>").toString("base64"),
        },
      });

      expect(attached.isError).toBe(true);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
