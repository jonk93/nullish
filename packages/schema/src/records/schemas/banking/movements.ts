import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { MovementsSchema } from "../../../db/schemas/banking/movements";
import { INSERT_OMIT_FIELDS, UPDATE_REQUIRED_FIELDS } from "../../../primitives";
import { BankMovementStatus } from "../../../db";
import * as z from "zod";
import { refineCurrencyValue } from "../../../db/_refine";

// Drizzle does not correctly infer the enum
const refineMovementEnums = {
  status: z.enum(BankMovementStatus),
};

// Drizzle limits the amounts to 8 bytes, i.e. roughly 9.2 units of a currency with 18 decimals
const refineMovements = {
  ...refineMovementEnums,
  amount: refineCurrencyValue,
  foreignAmount: refineCurrencyValue.nullable(),
  bankFeesAmount: refineCurrencyValue.nullable(),
};

export const SelectMovementsSchema = createSelectSchema(MovementsSchema, refineMovements);
export const InsertMovementsSchema = createInsertSchema(MovementsSchema, {
  ...refineMovements,
  foreignAmount: refineMovements.foreignAmount.optional(),
  bankFeesAmount: refineMovements.bankFeesAmount.optional(),
}).omit({
  ...INSERT_OMIT_FIELDS,
  status: true,
});

export const FilterMovementsSchema = z.strictObject({
  status: refineMovementEnums.status.optional(),
  bookedOnFrom: SelectMovementsSchema.shape.bookedOn.optional(),
  bookedOnTo: SelectMovementsSchema.shape.bookedOn.optional(),
  reference: z
    .string()
    .optional()
    .describe(
      "Part of the reference given with the payment, e.g. the payment reference of an invoice",
    ),
  documents: z
    .enum(["with", "without"])
    .optional()
    .describe("Only the movements with, or without, a file on their booking or their purchases"),
});

// Only the status of a movement changes once imported
export const UpdateMovementsSchema = createUpdateSchema(MovementsSchema, {
  status: z.enum(BankMovementStatus),
})
  .pick({ status: true, version: true })
  .required(UPDATE_REQUIRED_FIELDS);
