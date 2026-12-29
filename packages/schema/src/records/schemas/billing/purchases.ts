import * as z from "zod";
import { createInsertSchema, createSelectSchema } from "drizzle-orm/zod";
import { PurchaseSettlementsSchema, PurchasesSchema } from "../../../db/schemas/billing/purchases";
import { PurchaseStatus } from "../../../db/constants/purchases";
import { refineCurrencyValue, refineExchangeRate } from "../../../db/_refine";
import { INSERT_OMIT_FIELDS } from "../../../primitives";

const refinePurchases = {
  supplier: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(500).nullable(),
  amount: refineCurrencyValue.refine((amount) => amount > 0n, {
    message: "The amount of a purchase is positive",
  }),
  exchangeRate: refineExchangeRate,
  paymentReference: z.string().trim().min(1).max(200).nullable(),
  status: z.enum(PurchaseStatus),
};

export const SelectPurchasesSchema = createSelectSchema(PurchasesSchema, refinePurchases);
export const InsertPurchasesSchema = createInsertSchema(PurchasesSchema, refinePurchases).omit(
  INSERT_OMIT_FIELDS,
);

export const SelectPurchaseSettlementsSchema = createSelectSchema(PurchaseSettlementsSchema, {
  amount: refineCurrencyValue,
});
