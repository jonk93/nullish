import { createInsertSchema, createSelectSchema } from "drizzle-orm/zod";
import { StatementsSchema } from "../../../db/schemas/banking/statements";
import { INSERT_OMIT_FIELDS } from "../../../primitives";
import { refineCurrencyValue } from "../../../db/_refine";

const refineStatements = {
  openingBalance: refineCurrencyValue,
  closingBalance: refineCurrencyValue,
};

export const SelectStatementsSchema = createSelectSchema(StatementsSchema, refineStatements);
export const InsertStatementsSchema = createInsertSchema(StatementsSchema, refineStatements).omit(
  INSERT_OMIT_FIELDS,
);
