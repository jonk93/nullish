import * as z from "zod";
import { BigIntCodec } from "@usenullish/nullish-common";
import { ServicesSchema } from "../../services";
import { BankMovementSchema } from "./bank-movements";

const {
  ReconcileMovementWithInvoiceArgsSchema,
  ReconcileMovementWithAccountArgsSchema,
  ReconcileMovementWithPayslipArgsSchema,
  ReconcileMovementWithPurchasesArgsSchema,
} = ServicesSchema.BankingSchema;

export const ReconcileBankMovementWithAccountRequestSchema = ReconcileMovementWithAccountArgsSchema;

const PurchasePartSchema = ReconcileMovementWithPurchasesArgsSchema.shape.purchases.element;

export const ReconcileBankMovementWithPurchasesRequestSchema =
  ReconcileMovementWithPurchasesArgsSchema.extend({
    purchases: z
      .array(
        PurchasePartSchema.extend({
          amount: BigIntCodec.optional().describe(
            "The part of the purchase this movement pays, in the smallest unit of the currency of the purchase. Required when the currencies differ. Otherwise defaults to the balance due",
          ),
        }),
      )
      .min(1)
      .max(100),
  });

export const ReconcileBankMovementRequestSchema = z.discriminatedUnion("type", [
  ReconcileMovementWithInvoiceArgsSchema,
  ReconcileMovementWithAccountArgsSchema,
  ReconcileMovementWithPayslipArgsSchema,
  ReconcileBankMovementWithPurchasesRequestSchema,
]);

export const ReconcileBankMovementResponseSchema = z.strictObject({
  bankMovement: BankMovementSchema,
});
