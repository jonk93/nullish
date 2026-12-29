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

const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
const systemAccounts = DbSchema.Ledger.SystemAccounts.SystemAccountsSchema;
const periods = DbSchema.Ledger.Periods.PeriodsSchema;
const postings = DbSchema.Ledger.Journal.PostingsSchema;

const LIST_QUERY = { limit: 50, offset: 0, sort: "bookedOn", direction: "asc" };
const PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");

// The receipt reaches the books before the card statement does.
describe("MCP: purchases", () => {
  let instance: DbInstance;
  let db: PostgresDbInstance;
  let organizationId: string;
  let expenseAccountId: string;
  let clearingAccountId: string;
  let cardAccountId: string;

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

    return {
      isError: isError === true,
      text: content[0]?.text,
      result: structuredContent?.result,
    };
  };

  const balance = async (accountId: string): Promise<bigint> => {
    const rows = await db
      .select({ debit: postings.debit, credit: postings.credit })
      .from(postings)
      .where(eq(postings.accountId, accountId));

    return rows.reduce((sum, { debit, credit }) => sum + debit - credit, 0n);
  };

  // One more transaction on the card, and its movement.
  const importOne = async (transaction: Record<string, unknown>): Promise<string> => {
    const cards = await callTool<{ data: { id: string }[] }>("list_bank_relations", {
      organizationId,
      query: { limit: 10, offset: 0, sort: "name", direction: "asc" },
    });
    const cardId = cards.result?.data[0]?.id ?? "";

    await callTool("import_card_transactions", {
      id: cardId,
      values: { source: { type: "transactions", transactions: [transaction] } },
    });

    const listed = await callTool<{
      data: { id: string; counterpartyName: string }[];
    }>("list_bank_movements", { bankRelationId: cardId, query: LIST_QUERY });

    return (
      listed.result?.data.find(
        ({ counterpartyName }) => counterpartyName === transaction["description"],
      )?.id ?? ""
    );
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

    const rows = await db
      .select()
      .from(accounts)
      .where(eq(accounts.organizationId, organizationId));
    const system = await db
      .select()
      .from(systemAccounts)
      .where(eq(systemAccounts.organizationId, organizationId));
    const parents = new Set(rows.map(({ parentId }) => parentId));
    const free = (type: AccountType) =>
      rows
        .filter(
          (row) =>
            row.type === type &&
            !parents.has(row.id) &&
            !system.some(({ accountId }) => accountId === row.id),
        )
        .map(({ id }) => id);

    [expenseAccountId = ""] = free(AccountType.EXPENSE);
    [clearingAccountId = "", cardAccountId = ""] = free(AccountType.LIABILITY);

    await db.insert(systemAccounts).values({
      organizationId,
      purpose: SystemAccountPurpose.EXPENSE_CLEARING,
      accountId: clearingAccountId,
    });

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

  test("books a restaurant receipt first, then settles it with the card transaction", async () => {
    // 1. At the restaurant: the photo of the bill, paid by card.
    const created = await callTool<{
      purchase: { id: string; status: string };
      remaining: { __bigint__: string };
      files: { fileName: string }[];
    }>("create_purchase", {
      organizationId,
      values: {
        supplier: "Restaurant Kronenhalle",
        issuedOn: { __date__: "2026-11-03" },
        paid: true,
        amount: { __bigint__: "9000" },
        currency: "CHF",
        expenseAccountId,
        file: {
          fileName: "bill.jpg",
          contentType: "image/jpeg",
          content: PHOTO,
        },
      },
    });
    expect(created.isError).toBe(false);
    expect(created.result).toMatchObject({
      purchase: { status: "open" },
      remaining: { __bigint__: "9000" },
      files: [{ fileName: "bill.jpg" }],
    });
    const purchaseId = created.result?.purchase.id ?? "";

    // The expense is in the books on the day of the bill, before any statement.
    expect(await balance(expenseAccountId)).toBe(9000n);
    expect(await balance(clearingAccountId)).toBe(-9000n);

    const inbox = await callTool<{ data: { purchase: { id: string } }[] }>("list_purchases", {
      organizationId,
      filters: { status: "open", paid: true },
    });
    expect(inbox.result?.data.map(({ purchase }) => purchase.id)).toEqual([purchaseId]);

    // 2. Days later: the card statement.
    const card = await callTool<{ bankRelation: { id: string } }>("create_bank_relation", {
      organizationId,
      values: {
        name: "Visa",
        cardLast4: "4242",
        currency: "CHF",
        accountId: cardAccountId,
      },
    });
    const cardId = card.result?.bankRelation.id ?? "";

    await callTool("import_card_transactions", {
      id: cardId,
      values: {
        source: {
          type: "transactions",
          transactions: [
            {
              bookedOn: { __date__: "2026-11-05" },
              amount: "-90.00",
              description: "KRONENHALLE ZH",
            },
            {
              bookedOn: { __date__: "2026-11-05" },
              amount: "-12.00",
              description: "SBB Mobile",
            },
          ],
        },
      },
    });

    const listed = await callTool<{
      data: { id: string; counterpartyName: string }[];
    }>("list_bank_movements", { bankRelationId: cardId, query: LIST_QUERY });
    const byName = (name: string) =>
      listed.result?.data.find(({ counterpartyName }) => counterpartyName === name)?.id ?? "";

    // 3. Which purchase does each transaction pay?
    const none = await callTool<{ data: unknown[] }>("list_purchase_matches", {
      organizationId,
      movementId: byName("SBB Mobile"),
    });
    expect(none.result?.data).toEqual([]);

    const matches = await callTool<{
      data: { purchase: { id: string }; reasons: string[]; certain: boolean }[];
    }>("list_purchase_matches", {
      organizationId,
      movementId: byName("KRONENHALLE ZH"),
    });
    expect(matches.result?.data).toMatchObject([
      {
        purchase: { id: purchaseId },
        reasons: ["amount", "date", "supplier"],
        certain: true,
      },
    ]);

    // 4. Settled: the movement is booked against the clearing account, not the expense.
    const settled = await callTool<{ bankMovement: { status: string } }>(
      "reconcile_bank_movement",
      {
        id: byName("KRONENHALLE ZH"),
        values: { type: "purchases", purchases: [{ purchaseId }] },
      },
    );
    expect(settled.isError).toBe(false);
    expect(settled.result?.bankMovement.status).toBe("reconciled");

    expect(await balance(expenseAccountId)).toBe(9000n);
    expect(await balance(clearingAccountId)).toBe(0n);
    expect(await balance(cardAccountId)).toBe(-9000n);

    const after = await callTool<{
      purchase: { status: string };
      settlements: { movementId: string }[];
    }>("get_purchase", { organizationId, id: purchaseId });
    expect(after.result).toMatchObject({
      purchase: { status: "settled" },
      settlements: [{ movementId: byName("KRONENHALLE ZH") }],
    });

    // 5. The photo is a file of the journal entry which books the purchase.
    const purchase = await callTool<{
      purchase: { journalEntryId: string };
      files: { id: string }[];
    }>("get_purchase", { organizationId, id: purchaseId });
    const file = await callTool<{ content: string }>("get_journal_entry_file", {
      journalEntryId: purchase.result?.purchase.journalEntryId,
      id: purchase.result?.files[0]?.id,
    });
    expect(file.result?.content).toBe(PHOTO);

    // Both transactions were listed as missing a file: now only the one without purchase.
    const missing = await callTool<{ data: { counterpartyName: string }[] }>(
      "list_bank_movements",
      {
        bankRelationId: cardId,
        query: LIST_QUERY,
        filters: { documents: "without" },
      },
    );
    expect(missing.result?.data.map(({ counterpartyName }) => counterpartyName)).toEqual([
      "SBB Mobile",
    ]);
  });

  test("the card was charged more than the bill: the tip is corrected on the purchase", async () => {
    const created = await callTool<{
      purchase: { id: string; journalEntryId: string };
    }>("create_purchase", {
      organizationId,
      values: {
        supplier: "Bar Zurich",
        issuedOn: { __date__: "2026-11-10" },
        paid: true,
        amount: { __bigint__: "4000" },
        currency: "CHF",
        expenseAccountId,
      },
    });
    const purchaseId = created.result?.purchase.id ?? "";

    const movementId = await importOne({
      bookedOn: { __date__: "2026-11-11" },
      amount: "-45.00",
      description: "BAR ZURICH",
    });

    // Proposed by supplier and date, not certain: the amounts differ.
    const matches = await callTool<{
      data: { reasons: string[]; certain: boolean }[];
    }>("list_purchase_matches", { organizationId, movementId });
    expect(matches.result?.data).toMatchObject([{ reasons: ["date", "supplier"], certain: false }]);

    const values = { type: "purchases", purchases: [{ purchaseId }] };
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const refused = await callTool("reconcile_bank_movement", {
        id: movementId,
        values,
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("The movement pays 4500, the purchases take 4000");
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }

    const updated = await callTool<{
      purchase: { journalEntryId: string };
      remaining: { __bigint__: string };
    }>("update_purchase", {
      organizationId,
      id: purchaseId,
      values: { version: 1, amount: { __bigint__: "4500" } },
    });
    expect(updated.result).toMatchObject({
      purchase: { journalEntryId: created.result?.purchase.journalEntryId },
      remaining: { __bigint__: "4500" },
    });

    const settled = await callTool("reconcile_bank_movement", {
      id: movementId,
      values,
    });
    expect(settled.isError).toBe(false);
    expect(await balance(clearingAccountId)).toBe(0n);
  });

  test("or booked as a difference when the movement is reconciled", async () => {
    const created = await callTool<{ purchase: { id: string } }>("create_purchase", {
      organizationId,
      values: {
        supplier: "Taxi",
        issuedOn: { __date__: "2026-11-12" },
        paid: true,
        amount: { __bigint__: "3000" },
        currency: "CHF",
        expenseAccountId,
      },
    });

    const movementId = await importOne({
      bookedOn: { __date__: "2026-11-12" },
      amount: "-33.00",
      description: "TAXI 444",
    });
    const before = await balance(expenseAccountId);

    const settled = await callTool("reconcile_bank_movement", {
      id: movementId,
      values: {
        type: "purchases",
        purchases: [{ purchaseId: created.result?.purchase.id }],
        differenceAccountId: expenseAccountId,
      },
    });

    expect(settled.isError).toBe(false);
    expect((await balance(expenseAccountId)) - before).toBe(300n);
    expect(await balance(clearingAccountId)).toBe(0n);
  });

  test("a receipt in euros paid with the card in francs leaves an exchange difference", async () => {
    const created = await callTool<{ purchase: { id: string } }>("create_purchase", {
      organizationId,
      values: {
        supplier: "Hotel Berlin",
        issuedOn: { __date__: "2026-11-14" },
        paid: true,
        amount: { __bigint__: "12000" },
        currency: "EUR",
        exchangeRate: 0.95,
        expenseAccountId,
      },
    });
    const purchaseId = created.result?.purchase.id ?? "";

    const movementId = await importOne({
      bookedOn: { __date__: "2026-11-15" },
      amount: "-115.80",
      description: "HOTEL BERLIN",
    });

    const candidates = await callTool<{
      data: { movement: { id: string }; reasons: string[]; certain: boolean }[];
    }>("list_movement_matches", { organizationId, id: purchaseId });
    expect(candidates.result?.data).toMatchObject([
      {
        movement: { id: movementId },
        reasons: ["amount", "date", "supplier"],
        certain: false,
      },
    ]);

    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const unspecified = await callTool("reconcile_bank_movement", {
        id: movementId,
        values: { type: "purchases", purchases: [{ purchaseId }] },
      });
      expect(unspecified.isError).toBe(true);
      expect(unspecified.text).toContain("apply in EUR");
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }

    const settled = await callTool("reconcile_bank_movement", {
      id: movementId,
      values: { type: "purchases", purchases: [{ purchaseId, amount: { __bigint__: "12000" } }] },
    });
    expect(settled.isError).toBe(false);

    const after = await callTool<{ purchase: { status: string } }>("get_purchase", {
      organizationId,
      id: purchaseId,
    });
    expect(after.result?.purchase.status).toBe("settled");

    // 120.00 EUR at 0.95 are 114.00 CHF, the card took 115.80: 1.80 lost on the exchange.
    const [loss] = await db
      .select({ accountId: systemAccounts.accountId })
      .from(systemAccounts)
      .where(
        and(
          eq(systemAccounts.organizationId, organizationId),
          eq(systemAccounts.purpose, SystemAccountPurpose.EXCHANGE_RATE_LOSSES),
        ),
      );
    expect(await balance(loss?.accountId ?? "")).toBe(180n);
  });
});
