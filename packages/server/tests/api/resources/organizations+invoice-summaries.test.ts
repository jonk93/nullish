import { describe, expect, test } from "bun:test";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import { exerciseInvoiceSettlement } from "../_invoice-settlement";
import { JournalCreateHandlers } from "../../../src/api/resources/_organizations+journal+create";
import { LinesHandlers } from "../../../src/api/resources/_invoices+lines";
import { InvoicesOpenHandlers } from "../../../src/api/resources/_invoices+open";
import { InvoicesPayHandlers } from "../../../src/api/resources/_invoices+pay";
import { InvoiceSummariesHandlers } from "../../../src/api/resources/_organizations+invoice-summaries";
import { createClient, createDraftInvoice } from "../../../../engine/tests/_test-utils";
import { createDraftInvoiceWithLine, ResourceTest, testGet, testList } from "./_test-utils";

describe("organization invoice summaries", () => {
  const context = ResourceTest.init({ resource: InvoiceSummariesHandlers });

  const rootPath = "/billing/invoice-summaries";

  const seed = (organizationId: string): Promise<string> =>
    createDraftInvoiceWithLine({ db: context.db, organizationId });

  const idOf = ({ invoice }: Record<string, unknown>): unknown => (invoice as { id: string }).id;

  const { GetInvoiceSummariesResponseSchema: listSchema, GetInvoiceSummaryResponseSchema: schema } =
    ApiSchema.InvoiceSummaries;

  testList({
    context,
    schema: listSchema,
    childPath: (organizationId) => `/organizations/${organizationId}/billing/invoice-summaries`,
    seed,
    idOf,
  });

  testGet({ context, schema, rootPath, resourceKey: "invoiceSummary", seed, idOf });

  test("returns the total of the invoices with count=exact", async () => {
    const { db, organizationId } = context;

    await seed(organizationId);

    const clientId = await createClient(db, organizationId);
    await createDraftInvoice(db, { organizationId, clientId });

    const response = await context.request({
      path: `/organizations/${organizationId}/billing/invoice-summaries?limit=1&offset=0&sort=createdAt&direction=asc&count=exact`,
      user: context.owner,
    });

    expect(response.status).toBe(200);

    const { data, pagination } = listSchema.parse(await response.json());

    expect(data).toHaveLength(1);
    expect(pagination).toEqual({ total: 2 });
  });

  test("applies a linked credit and payment to an invoice with mixed VAT", async () => {
    const app = context.createApp();
    for (const resource of [
      JournalCreateHandlers,
      LinesHandlers,
      InvoicesOpenHandlers,
      InvoicesPayHandlers,
    ]) {
      resource.create({ app }).register();
    }
    await exerciseInvoiceSettlement({
      db: context.db,
      organizationId: context.organizationId,
      request: async ({ name, path, args, reject }) => {
        const response = await context.request({
          app,
          path,
          user: context.owner,
          body: args.values,
          method: name === "get_invoice_summary" ? "GET" : "POST",
        });
        const body = await response.json();
        if (reject) {
          expect(response.status).toBe(422);
          expect(body).toMatchObject({ error: expect.stringContaining("charge") });
        } else {
          expect(response.ok, JSON.stringify(body)).toBeTrue();
        }
        return body;
      },
    });
  });

  test("returns the totals of the lines of the invoice", async () => {
    const invoiceId = await seed(context.organizationId);

    const response = await context.request({
      path: `${rootPath}/${invoiceId}`,
      user: context.owner,
    });

    const { invoiceSummary } = schema.parse(await response.json());

    expect(invoiceSummary?.amounts.totals).toEqual({
      roundingDifference: 0n,
      subtotal: 1000n,
      vat: 0n,
      total: 1000n,
    });
  });
});
