import * as z from "zod";
import { PaginationResponseSchema } from "../common/query";
import { BigIntCodec, DateCodec } from "@usenullish/nullish-common";
import { CompositesSchema } from "../../composites";
import { ClientBillingSettingsResponseSchema } from "./clients+billing+settings";
import { GetInvoicesFiltersQuerySchema, GetInvoicesFiltersSchema, InvoiceSchema } from "./invoices";

const InvoiceTotalsSchema = z.strictObject({
  roundingDifference: BigIntCodec,
  subtotal: BigIntCodec,
  vat: BigIntCodec,
  total: BigIntCodec,
});

const InvoiceBalanceSchema = z.strictObject({
  setOff: BigIntCodec.describe(
    "What the set-off lines settle of the total, after VAT, without any payment",
  ),
  paid: BigIntCodec,
  remaining: BigIntCodec.describe(
    "What remains to pay: the total minus the set-offs and the payments",
  ),
});

const InvoiceShareSchema = z.strictObject({
  vatRateId: CompositesSchema.InvoiceSummariesSchema.InvoiceShareSchema.shape.vatRateId,
  subtotal: BigIntCodec,
  vat: BigIntCodec,
  total: BigIntCodec,
});

export const InvoiceSummarySchema = z.strictObject({
  availableCredits: z
    .array(
      CompositesSchema.InvoiceSummariesSchema.AvailableCreditSchema.extend({
        remaining: BigIntCodec,
        validOn: DateCodec,
      }),
    )
    .optional(),
  invoice: InvoiceSchema,
  client: CompositesSchema.InvoiceSummariesSchema.InvoiceClientSchema,
  clientBillingSettings: ClientBillingSettingsResponseSchema.nullable(),
  amounts: z.strictObject({
    totals: InvoiceTotalsSchema,
    shares: z
      .array(InvoiceShareSchema)
      .describe("The totals by VAT rate: a line follows the rate of the invoice or its own"),
    balance: InvoiceBalanceSchema,
  }),
});

export const GetInvoiceSummariesResponseSchema = z.strictObject({
  data: z.array(InvoiceSummarySchema),
  pagination: PaginationResponseSchema.optional(),
});
export const GetInvoiceSummaryResponseSchema = z.strictObject({
  invoiceSummary: InvoiceSummarySchema.nullish(),
});

export const GetInvoiceSummariesFiltersSchema = GetInvoicesFiltersSchema;
export const GetInvoiceSummariesFiltersQuerySchema = GetInvoicesFiltersQuerySchema;
