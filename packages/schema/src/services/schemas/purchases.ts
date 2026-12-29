import * as z from "zod";
import { RecordsSchema } from "../../records";
import { AttachJournalFileArgsSchema } from "./journal-files";

const { SelectPurchasesSchema, SelectPurchaseSettlementsSchema } =
  RecordsSchema.Billing.PurchasesSchema;
const { SelectJournalEntryFilesSchema } = RecordsSchema.Ledger.JournalFilesSchema;
const { SelectMovementsSchema } = RecordsSchema.Banking.MovementsSchema;

const Shape = SelectPurchasesSchema.shape;

const PurchaseValuesSchema = z.strictObject({
  supplier: Shape.supplier,
  description: Shape.description.optional(),
  issuedOn: Shape.issuedOn,
  dueOn: Shape.dueOn.optional(),
  // Already paid, e.g. a restaurant bill paid by card: only its payment has to be found.
  paid: z.boolean(),
  // VAT included, in the smallest unit of the currency.
  amount: Shape.amount,
  currency: Shape.currency,
  // Value of one unit of the currency in the base currency, required when they differ.
  exchangeRate: Shape.exchangeRate.optional(),
  expenseAccountId: Shape.expenseAccountId,
  vatRateId: Shape.vatRateId.optional(),
  // By default the system account of its kind: creditor for an invoice to pay, expense clearing
  // for an expense already paid.
  clearingAccountId: Shape.clearingAccountId.optional(),
  paymentReference: Shape.paymentReference.optional(),
});

export const CreatePurchaseArgsSchema = PurchaseValuesSchema.extend({
  paid: z.boolean().default(false),
  // The invoice or the receipt, added in the same step.
  file: AttachJournalFileArgsSchema.optional(),
  movementId: SelectMovementsSchema.shape.id
    .optional()
    .describe(
      "Book and settle against this exact outgoing movement in the same transaction. The amount and currency must match.",
    ),
});

// Only what changes. The booking of the purchase is corrected with it.
export const UpdatePurchaseArgsSchema = PurchaseValuesSchema.partial().extend({
  version: Shape.version,
});

// A purchase with what its movements have paid of it, and the files of its booking.
export const PurchaseSummarySchema = z.strictObject({
  purchase: SelectPurchasesSchema,
  settled: z.bigint().nonnegative(),
  remaining: z.bigint().nonnegative(),
  files: z.array(SelectJournalEntryFilesSchema),
  settlements: z.array(
    SelectPurchaseSettlementsSchema.extend({
      bookedOn: SelectMovementsSchema.shape.bookedOn,
      bankRelationId: SelectMovementsSchema.shape.bankRelationId,
    }),
  ),
});

export const ListPurchasesArgsSchema = z.strictObject({
  status: Shape.status.optional(),
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.int().min(1).max(100).optional().describe("Page size, 50 by default"),
  offset: z.int().min(0).optional(),
  paid: z.boolean().optional(),
});

// Why a movement could be the payment of a purchase, the strongest first. Between two currencies
// the amount is only about the same, at the exchange rate of the purchase.
const MatchReasonsSchema = z.array(z.enum(["reference", "amount", "date", "supplier"]));

export const PurchaseMatchSchema = z.strictObject({
  purchase: SelectPurchasesSchema,
  remaining: Shape.amount,
  reasons: MatchReasonsSchema,
  // A unique exact amount in both directions, supported by reference or date with no conflicting reference.
  certain: z.boolean(),
});

export const MovementMatchSchema = z.strictObject({
  movement: SelectMovementsSchema,
  reasons: MatchReasonsSchema,
  certain: z.boolean(),
});
