import * as z from "zod";
import { RecordsSchema } from "../../records";
import { SelectInvoiceSummariesSchema } from "./invoice-summaries";
import { SelectPayslipSummariesSchema } from "./payslip-summaries";
import { PurchaseMatchSchema } from "../../services/schemas/purchases";

export const SuggestionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("invoice"),
    invoiceSummary: SelectInvoiceSummariesSchema,
  }),
  z.strictObject({
    type: z.literal("payslip"),
    payslipSummary: SelectPayslipSummariesSchema,
  }),
  // The open purchases the movement could pay, the likeliest first.
  z.strictObject({
    type: z.literal("purchases"),
    matches: z.array(PurchaseMatchSchema).min(1),
  }),
]);

export const SelectMovementSummariesSchema = z.strictObject({
  movement: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
  suggestion: SuggestionSchema.nullable(),
});

export const FilterMovementSummariesSchema =
  RecordsSchema.Banking.MovementsSchema.FilterMovementsSchema;
