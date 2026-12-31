import { DbCollectionLineSummaries } from "@usenullish/nullish-engine/billing";
import {
  ApiSchema,
  CommonSchema,
  encodeLineSummaryResponse,
} from "@usenullish/nullish-schema/server";
import * as z from "zod";
import { toJsonSchema } from "../types/json-response";
import { READ_ONLY_TOOL, McpTools, type McpToolsInitArgs } from "./_tools";

export class McpToolsInvoiceLineSummaries extends McpTools {
  private constructor(args: McpToolsInitArgs) {
    super(args);
  }

  static create(args: McpToolsInitArgs): McpToolsInvoiceLineSummaries {
    return new this(args);
  }

  override registerReadOnlyTools() {
    this.#registerListInvoiceLineSummaries();
  }

  override registerWriteTools() {}

  #registerListInvoiceLineSummaries() {
    this.registerTool({
      title: "list_invoice_line_summaries",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns invoice lines with their amounts. Discounts reduce the taxable base. Set-offs reduce the amount due after VAT. Both have negative amounts.",
      inputSchema: z.strictObject({
        invoiceId: ApiSchema.Invoices.InvoiceSchema.shape.id,
        query: CommonSchema.Query.ListQuerySchema,
        filters: ApiSchema.LineSummaries.GetLineSummariesFiltersSchema.optional(),
      }),
      outputSchema: toJsonSchema(ApiSchema.LineSummaries.GetLineSummariesResponseSchema),
      fn: async ({ invoiceId, query, filters }) => {
        const result = await DbCollectionLineSummaries.create({
          ...this._args,
          foreignKeyId: invoiceId,
        }).list({ ...query, filters });

        return this.mapResult(result, ({ data: lineSummaries, pagination }) => ({
          data: lineSummaries.map(encodeLineSummaryResponse),
          pagination,
        }));
      },
    });
  }
}
