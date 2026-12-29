import * as z from "zod";
import { CARD_IMPORT_MAX_TRANSACTIONS } from "../../db";
import { BigIntCodec, DateCodec, DateSchema } from "@usenullish/nullish-common";
import { ServicesSchema } from "../../services";

const {
  CardTransactionSchema,
  ImportCardTransactionsArgsSchema,
  ImportCardTransactionsResultSchema,
} = ServicesSchema.BankingSchema;

const CardDateCodec = DateSchema.extend({ __date__: z.iso.date() }).pipe(DateCodec);

const [CsvSourceSchema] = ImportCardTransactionsArgsSchema.shape.source.options;

export const ImportCardTransactionsRequestSchema = ImportCardTransactionsArgsSchema.extend({
  source: z.discriminatedUnion("type", [
    CsvSourceSchema,
    z.strictObject({
      type: z.literal("transactions"),
      transactions: z
        .array(
          CardTransactionSchema.extend({
            bookedOn: CardDateCodec,
            valueOn: CardDateCodec.optional(),
          }),
        )
        .min(1)
        .max(CARD_IMPORT_MAX_TRANSACTIONS),
    }),
  ]),
});

export const ImportCardTransactionsResponseSchema = ImportCardTransactionsResultSchema.extend({
  period: z.strictObject({ startOn: DateCodec, endOn: DateCodec }).nullable(),
  total: BigIntCodec.describe(
    "The sum of the new transactions, in the smallest unit of the currency of the card",
  ),
  closingBalance: BigIntCodec.describe(
    "What the card owes after them, negative, in the smallest unit of its currency",
  ),
});
