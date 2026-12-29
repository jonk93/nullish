import * as z from "zod";
import { createInsertSchema, createSelectSchema } from "drizzle-orm/zod";
import {
  PurchaseFilesSchema,
  PurchaseJournalEntriesSchema,
  PurchaseSettlementsSchema,
  PurchasesSchema,
} from "../../../db/schemas/billing/purchases";
import { PurchaseJournalEntryType, PurchaseStatus } from "../../../db/constants/purchases";
import {
  MOVEMENT_DOCUMENT_CONTENT_TYPES,
  MOVEMENT_DOCUMENT_MAX_SIZE,
} from "../../../db/constants/movement-documents";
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

export const SelectPurchaseJournalEntriesSchema = createSelectSchema(PurchaseJournalEntriesSchema, {
  type: z.enum(PurchaseJournalEntryType),
});

export const SelectPurchaseSettlementsSchema = createSelectSchema(PurchaseSettlementsSchema, {
  amount: refineCurrencyValue,
});

export const SelectPurchaseFilesSchema = createSelectSchema(PurchaseFilesSchema, {
  // Without folders: only the name is kept, whatever path the client sent.
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((name) => !/[\\/]/.test(name) && [...name].every((char) => char >= " "), {
      message: "A file name contains no path nor control character",
    }),
  contentType: z.enum(MOVEMENT_DOCUMENT_CONTENT_TYPES),
  size: z.int().positive().max(MOVEMENT_DOCUMENT_MAX_SIZE),
});
