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
});

// Only what changes. The booking of the purchase is corrected with it.
export const UpdatePurchaseArgsSchema = PurchaseValuesSchema.partial();

// A purchase with what its movements have paid of it, and the files of its booking.
export const PurchaseSummarySchema = z.strictObject({
  purchase: SelectPurchasesSchema,
  settled: Shape.amount,
  remaining: Shape.amount,
  files: z.array(SelectJournalEntryFilesSchema),
  settlements: z.array(SelectPurchaseSettlementsSchema),
});

export const ListPurchasesArgsSchema = z.strictObject({
  status: Shape.status.optional(),
  paid: z.boolean().optional(),
});

// Why a movement could be the payment of a purchase, the strongest first. Between two currencies
// the amount is only about the same, at the exchange rate of the purchase.
const MatchReasonsSchema = z.array(z.enum(["reference", "amount", "date", "supplier"]));

export const PurchaseMatchSchema = z.strictObject({
  purchase: SelectPurchasesSchema,
  remaining: Shape.amount,
  reasons: MatchReasonsSchema,
  // The only purchase which matches by its exact amount, with its reference or close to its date.
  certain: z.boolean(),
});

export const MovementMatchSchema = z.strictObject({
  movement: SelectMovementsSchema,
  reasons: MatchReasonsSchema,
  certain: z.boolean(),
});
