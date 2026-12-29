import * as z from "zod";
import { RecordsSchema } from "../../records";
import { refineExchangeRate } from "../../db/_refine";
import { CURRENCY_VALUE_PRECISION } from "../../db/constants/currencies";
import {
  CARD_IMPORT_MAX_CSV_LENGTH,
  CARD_IMPORT_MAX_TRANSACTIONS,
  CARD_PRESETS,
} from "../../db/constants/cards";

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

// A decimal number as text, e.g. "-12.35": amounts keep their exact value, whatever the currency.
const DecimalSchema = z
  .string()
  .max(CURRENCY_VALUE_PRECISION + 2)
  .regex(/^-?\d+(\.\d+)?$/, "A decimal number, e.g. -12.35");
const PositiveDecimalSchema = z
  .string()
  .max(CURRENCY_VALUE_PRECISION + 1)
  .regex(/^\d+(\.\d+)?$/, "A positive decimal number");

const SelectMovementsShape = RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema.shape;

// A transaction of a credit card, as an issuer lists it.
export const CardTransactionSchema = z.strictObject({
  bookedOn: SelectMovementsShape.bookedOn,
  // The day of the purchase, when it differs from the day it was booked.
  valueOn: SelectMovementsShape.bookedOn.optional(),
  // In the currency of the card and signed for the card: negative when money was spent, positive
  // for a refund or a payment of the bill.
  amount: DecimalSchema,
  // The merchant, or the text of the issuer.
  description: z.string().trim().min(1).max(500),
  // The identifier the issuer gives the transaction, when it has one.
  reference: z.string().trim().min(1).max(200).optional(),
  // The amount in the currency of the purchase, when it is not the one of the card.
  foreignAmount: PositiveDecimalSchema.optional(),
  foreignCurrency: SelectMovementsShape.currency.optional(),
  // The fees charged by the issuer for the transaction, in the currency of the card.
  feesAmount: PositiveDecimalSchema.optional(),
});

export const ImportCardTransactionsArgsSchema = z.strictObject({
  source: z.discriminatedUnion("type", [
    // The CSV export of the issuer, as text.
    z.strictObject({
      type: z.literal("csv"),
      content: z.string().min(1).max(CARD_IMPORT_MAX_CSV_LENGTH),
      // Detected from the headings of the file when not given.
      preset: z.enum(CARD_PRESETS).optional(),
    }),
    // Transactions read by the caller, e.g. from a PDF statement or from the API of an issuer.
    z.strictObject({
      type: z.literal("transactions"),
      transactions: z.array(CardTransactionSchema).min(1).max(CARD_IMPORT_MAX_TRANSACTIONS),
    }),
  ]),
  // Reads and checks the transactions without importing them.
  dryRun: z.boolean().default(false),
});

export const ImportCardTransactionsResultSchema = z.strictObject({
  // The layout the CSV file was read with.
  preset: z.enum(CARD_PRESETS).optional(),
  dryRun: z.boolean(),
  transactions: z.strictObject({
    // New for the card: imported, or to be imported with a dry run.
    inserted: z.number().int().nonnegative(),
    // Already imported before.
    existing: z.number().int().nonnegative(),
    // Lines of the file which are not a transaction: totals, pending or without amount.
    skipped: z.number().int().nonnegative(),
  }),
  period: z
    .strictObject({
      startOn: SelectMovementsShape.bookedOn,
      endOn: SelectMovementsShape.bookedOn,
    })
    .nullable(),
  // The sum of the new transactions, and what the card owes (negative) after them.
  total: SelectMovementsShape.amount,
  closingBalance: SelectMovementsShape.amount,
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

const SelectPurchasesShape = RecordsSchema.Billing.PurchasesSchema.SelectPurchasesSchema.shape;

// The movement pays purchases: supplier invoices, or expenses entered before their payment.
export const ReconcileMovementWithPurchasesArgsSchema = z.strictObject({
  type: z.literal("purchases"),
  exchangeRate: MovementExchangeRateSchema,
  purchases: z
    .array(
      z.strictObject({
        purchaseId: SelectPurchasesShape.id,
        version: SelectPurchasesShape.version.optional(),
        correct: z
          .boolean()
          .optional()
          .describe(
            "For one same-currency purchase, adjust the outstanding amount to this payment atomically. Requires version. Omit amount and differenceAccountId.",
          ),
        // The part of the purchase this movement pays, in its document currency.
        // Only same-currency payments default to the remaining balance.
        amount: SelectPurchasesShape.amount.optional(),
      }),
    )
    .min(1)
    .max(100),
  differenceAccountId: RecordsSchema.Ledger.AccountsSchema.SelectAccountsSchema.shape.id
    .optional()
    .describe(
      "The account which takes what the movement pays more or less than the purchases: a tip, a fee, a discount, a rounding. Between two currencies the difference is an exchange gain or loss, booked on the system accounts for it unless this account is given",
    ),
});

export const ReconcileMovementArgsSchema = z.discriminatedUnion("type", [
  ReconcileMovementWithInvoiceArgsSchema,
  ReconcileMovementWithAccountArgsSchema,
  ReconcileMovementWithPayslipArgsSchema,
  ReconcileMovementWithPurchasesArgsSchema,
]);
