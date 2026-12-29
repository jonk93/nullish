import * as z from "zod";
import { RecordsSchema } from "../../records";
import { AttachMovementDocumentArgsSchema } from "./banking";

const { SelectPurchasesSchema, SelectPurchaseFilesSchema, SelectPurchaseSettlementsSchema } =
  RecordsSchema.Billing.PurchasesSchema;

const MovementId = RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema.shape.id;

export const PurchaseFileArgsSchema = AttachMovementDocumentArgsSchema;

export const CreatePurchaseArgsSchema = z.strictObject({
  supplier: SelectPurchasesSchema.shape.supplier,
  description: SelectPurchasesSchema.shape.description.optional(),
  issuedOn: SelectPurchasesSchema.shape.issuedOn,
  dueOn: SelectPurchasesSchema.shape.dueOn.optional(),
  // Already paid, e.g. a restaurant bill paid by card: only its payment has to be found.
  paid: z.boolean().default(false),
  amount: SelectPurchasesSchema.shape.amount,
  currency: SelectPurchasesSchema.shape.currency,
  exchangeRate: SelectPurchasesSchema.shape.exchangeRate.optional(),
  expenseAccountId: SelectPurchasesSchema.shape.expenseAccountId,
  vatRateId: SelectPurchasesSchema.shape.vatRateId.optional(),
  // By default the system account of its kind: creditor for an invoice to pay, expense clearing
  // for an expense already paid.
  clearingAccountId: SelectPurchasesSchema.shape.clearingAccountId.optional(),
  paymentReference: SelectPurchasesSchema.shape.paymentReference.optional(),
  // The invoice or the receipt, added in the same step.
  file: PurchaseFileArgsSchema.optional(),
});

// A purchase with what its movements have paid of it.
export const PurchaseSummarySchema = z.strictObject({
  purchase: SelectPurchasesSchema,
  settled: SelectPurchasesSchema.shape.amount,
  remaining: SelectPurchasesSchema.shape.amount,
  files: z.array(SelectPurchaseFilesSchema),
  settlements: z.array(SelectPurchaseSettlementsSchema),
});

export const ListPurchasesArgsSchema = z.strictObject({
  status: SelectPurchasesSchema.shape.status.optional(),
  paid: z.boolean().optional(),
});

// The purchases a movement pays. Together they take the whole movement: what a movement pays more
// or less than a purchase is corrected on the purchase, not left on the clearing account.
export const SettlePurchasesArgsSchema = z.strictObject({
  purchases: z
    .array(
      z.strictObject({
        purchaseId: SelectPurchasesSchema.shape.id,
        // The part of the purchase this movement pays. By default what remains due.
        amount: SelectPurchasesSchema.shape.amount.optional(),
      }),
    )
    .min(1)
    .max(100),
});

export const PurchaseMatchSchema = z.strictObject({
  purchase: SelectPurchasesSchema,
  remaining: SelectPurchasesSchema.shape.amount,
  // Why it could be the purchase the movement pays, the strongest first.
  reasons: z.array(z.enum(["reference", "amount", "date", "supplier"])),
  // Only one purchase matches by reference, or by amount close to the date: it can be settled
  // without asking.
  certain: z.boolean(),
});

export const MatchPurchasesArgsSchema = z.strictObject({ movementId: MovementId });
