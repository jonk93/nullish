import * as z from "zod";
import { RecordsSchema } from "../../records";
import { refineExchangeRate } from "../../db/_refine";

export const ImportStatementsArgsSchema = z.strictObject({
  file: z.instanceof(Uint8Array),
});

export const ImportStatementsResultSchema = z.strictObject({
  statements: z.strictObject({
    processed: z.number().int().nonnegative(),
    ignored: z.number().int().nonnegative(),
  }),
  movements: z.strictObject({
    inserted: z.number().int().nonnegative(),
    existing: z.number().int().nonnegative(),
  }),
});

export const SyncWalletArgsSchema = z.strictObject({
  // Only used by the first sync, the next ones continue where the last one ended.
  startOn: RecordsSchema.Banking.StatementsSchema.SelectStatementsSchema.shape.startOn.optional(),
});

export const SyncWalletResultSchema = z.strictObject({
  movements: ImportStatementsResultSchema.shape.movements.extend({
    // Booked without asking, only for a wallet with autoReconcile
    reconciled: z.number().int().nonnegative(),
  }),
});

export const PreviewStatementsArgsSchema = ImportStatementsArgsSchema;

const SelectStatementsSchema = RecordsSchema.Banking.StatementsSchema.SelectStatementsSchema;
const SelectMovementsSchema = RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema;

const PreviewStatementBaseSchema = SelectStatementsSchema.pick({
  bankStatementId: true,
  startOn: true,
  endOn: true,
  openingBalance: true,
  closingBalance: true,
  currency: true,
});

export const PreviewNewStatementSchema = PreviewStatementBaseSchema.extend({
  type: z.literal("new"),
  movements: z.strictObject({
    counts: z.strictObject({
      new: z.number().int().nonnegative(),
      existing: z.number().int().nonnegative(),
    }),
    amounts: z.strictObject({
      // sum of the movements received - e.g. some invoices were paid
      received: SelectMovementsSchema.shape.amount,
      // sum of the money that left the account
      paid: SelectMovementsSchema.shape.amount,
    }),
    firstBookedOn: SelectMovementsSchema.shape.bookedOn.nullable(),
  }),
});

export const PreviewAlreadyImportedStatementSchema = PreviewStatementBaseSchema.extend({
  type: z.literal("already_imported"),
});

export const PreviewStatementSchema = z.discriminatedUnion("type", [
  PreviewNewStatementSchema,
  PreviewAlreadyImportedStatementSchema,
]);

export const PreviewStatementsResultSchema = z.strictObject({
  statements: z.array(PreviewStatementSchema),
});

// Required for a movement in another currency than the base currency, for which there is no default.
const MovementExchangeRateSchema = refineExchangeRate
  .optional()
  .describe(
    "Value of one unit of the currency of the movement in the base currency, required when they differ",
  );

export const ReconcileMovementWithInvoiceArgsSchema = z.strictObject({
  type: z.literal("invoice"),
  exchangeRate: MovementExchangeRateSchema,
  invoiceId: RecordsSchema.Billing.InvoicesSchema.SelectInvoicesSchema.shape.id,
});

export const ReconcileMovementWithAccountArgsSchema = z.strictObject({
  type: z.literal("account"),
  exchangeRate: MovementExchangeRateSchema,
  accountId: RecordsSchema.Ledger.AccountsSchema.SelectAccountsSchema.shape.id,
  description: RecordsSchema.Ledger.PostingsSchema.SelectPostingsSchema.shape.description,
  vatRateId: RecordsSchema.Ledger.PostingsSchema.SelectPostingsSchema.shape.vatRateId.optional(),
});

export const ReconcileMovementWithPayslipArgsSchema = z.strictObject({
  type: z.literal("payslip"),
  payslipId: RecordsSchema.Payroll.PayslipsSchema.SelectPayslipsSchema.shape.id,
});

export const ReconcileMovementArgsSchema = z.discriminatedUnion("type", [
  ReconcileMovementWithInvoiceArgsSchema,
  ReconcileMovementWithAccountArgsSchema,
  ReconcileMovementWithPayslipArgsSchema,
]);
