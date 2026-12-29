import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { type DbInstance, openDb } from "@usenullish/nullish-db";
import type { TriggerJobs } from "@usenullish/nullish-schema/jobs";
import { AccountType, DbSchema, type PostgresDbInstance } from "@usenullish/nullish-schema/db";
import { eq } from "drizzle-orm";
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

  test("creates a card, imports its transactions, attaches a receipt and books the expense", async () => {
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

    // 4. The receipt of the hotel.
    const attached = await callTool<{ document: { id: string; fileName: string; size: number } }>(
      "attach_bank_movement_document",
      {
        movementId: hotelId,
        values: { fileName: "hotel.pdf", contentType: "application/pdf", content: PDF },
      },
    );
    expect(attached.isError).toBe(false);
    expect(attached.result?.document).toMatchObject({ fileName: "hotel.pdf", size: 22 });

    expect(
      (await listMissing()).result?.data.map(({ counterpartyName }) => counterpartyName),
    ).toEqual(["SBB Mobile"]);

    const read = await callTool<{ content: string; document: { contentType: string } }>(
      "get_bank_movement_document",
      { movementId: hotelId, id: attached.result?.document.id },
    );
    expect(read.result?.content).toBe(PDF);
    expect(read.result?.document.contentType).toBe("application/pdf");

    // 5. The expense, booked between the expense account and the liability of the card.
    const reconciled = await callTool<{ bankMovement: { status: string } }>(
      "reconcile_bank_movement",
      {
        id: hotelId,
        values: { type: "account", accountId: expenseAccountId, description: "Hotel Berlin" },
      },
    );
    expect(reconciled.isError).toBe(false);
    expect(reconciled.result?.bankMovement.status).toBe("reconciled");

    const booked = await db
      .select({ accountId: postings.accountId, debit: postings.debit, credit: postings.credit })
      .from(postings)
      .where(eq(postings.organizationId, organizationId));

    expect(booked.toSorted((a, b) => Number(b.debit - a.debit))).toEqual([
      { accountId: expenseAccountId, debit: 11400n, credit: 0n },
      { accountId: liabilityAccountId, debit: 0n, credit: 11400n },
    ]);

    // The receipt stays with the movement once it is booked.
    const documents = await callTool<{ data: { fileName: string }[] }>(
      "list_bank_movement_documents",
      { movementId: hotelId },
    );
    expect(documents.result?.data).toMatchObject([{ fileName: "hotel.pdf" }]);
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
      const attached = await callTool("attach_bank_movement_document", {
        movementId: crypto.randomUUID(),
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
