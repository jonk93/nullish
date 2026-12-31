import * as z from "zod";
import { RecordsSchema } from "../../records";

export const InvoiceTotalsSchema = z.strictObject({
  roundingDifference: z.bigint(),
  subtotal: z.bigint(),
  vat: z.bigint(),
  total: z.bigint(),
});

export const InvoiceBalanceSchema = z.strictObject({
  setOff: z
    .bigint()
    .describe("What the set-off lines settle of the total, after VAT, without any payment"),
  paid: z.bigint(),
  remaining: z
    .bigint()
    .describe("What remains to pay: the total minus the set-offs and the payments"),
});

// The part of the invoice charged at one VAT rate
export const InvoiceShareSchema = z.strictObject({
  vatRateId: RecordsSchema.Billing.InvoicesSchema.SelectInvoicesSchema.shape.vatRateId,
  subtotal: z.bigint(),
  vat: z.bigint(),
  total: z.bigint(),
});

export const InvoiceAmountsSchema = z.strictObject({
  totals: InvoiceTotalsSchema,
  shares: z.array(InvoiceShareSchema),
  balance: InvoiceBalanceSchema,
});

export const InvoiceClientSchema = RecordsSchema.Billing.ClientsSchema.SelectClientsSchema.pick({
  name: true,
});

export const AvailableCreditSchema = RecordsSchema.Ledger.PostingsSchema.SelectPostingsSchema.pick({
  accountId: true,
  description: true,
}).extend({
  postingId: RecordsSchema.Ledger.PostingsSchema.SelectPostingsSchema.shape.id,
  remaining: z.bigint(),
  validOn: z.date(),
  number: z.number(),
});

export const SelectInvoiceSummariesSchema = z.strictObject({
  availableCredits: z.array(AvailableCreditSchema).optional(),
  invoice: RecordsSchema.Billing.InvoicesSchema.SelectInvoicesSchema,
  client: InvoiceClientSchema,
  clientBillingSettings:
    RecordsSchema.Billing.ClientBillingSchema.SelectClientBillingSettingsSchema.nullable(),
  amounts: InvoiceAmountsSchema,
});

export const FilterInvoiceSummariesSchema =
  RecordsSchema.Billing.InvoicesSchema.FilterInvoicesSchema;
