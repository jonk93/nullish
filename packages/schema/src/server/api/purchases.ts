import * as z from "zod";
import { BigIntCodec, DateCodec } from "@usenullish/nullish-common";
import { RecordsSchema } from "../../records";
import { ServicesSchema } from "../../services";
import { withAuditFieldsCodecs } from "./_audit";

const Records = RecordsSchema.Billing.PurchasesSchema;
const Services = ServicesSchema.PurchasesSchema;

const Amount = BigIntCodec.describe("In the smallest unit of the currency, VAT included");

export const PurchaseSchema = withAuditFieldsCodecs(Records.SelectPurchasesSchema).extend({
  issuedOn: DateCodec,
  dueOn: DateCodec.nullable(),
  amount: Amount,
});

export const PurchaseFileSchema = withAuditFieldsCodecs(Records.SelectPurchaseFilesSchema);

export const PurchaseSettlementSchema = withAuditFieldsCodecs(
  Records.SelectPurchaseSettlementsSchema,
).extend({ amount: Amount });

export const PurchaseSummarySchema = z.strictObject({
  purchase: PurchaseSchema,
  settled: Amount,
  remaining: Amount,
  files: z.array(PurchaseFileSchema),
  settlements: z.array(PurchaseSettlementSchema),
});

export const CreatePurchaseRequestSchema = Services.CreatePurchaseArgsSchema.extend({
  issuedOn: DateCodec,
  dueOn: DateCodec.nullable().optional(),
  amount: Amount,
});

export const ListPurchasesRequestSchema = Services.ListPurchasesArgsSchema;

export const ListPurchasesResponseSchema = z.strictObject({ data: z.array(PurchaseSummarySchema) });

export const PurchaseResponseSchema = z.strictObject({ purchase: PurchaseSchema });

export const PurchaseFileRequestSchema = Services.PurchaseFileArgsSchema;

export const PurchaseFileResponseSchema = z.strictObject({ file: PurchaseFileSchema });

export const PurchaseFileContentResponseSchema = PurchaseFileResponseSchema.extend({
  content: z.base64().describe("The file, encoded in base64"),
});

export const PurchaseMatchesResponseSchema = z.strictObject({
  data: z.array(
    Services.PurchaseMatchSchema.extend({ purchase: PurchaseSchema, remaining: Amount }),
  ),
});

export const SettlePurchasesRequestSchema = z.strictObject({
  purchases: z
    .array(
      z.strictObject({
        purchaseId: Records.SelectPurchasesSchema.shape.id,
        amount: Amount.optional(),
      }),
    )
    .min(1)
    .max(100),
  exchangeRate: Records.SelectPurchasesSchema.shape.exchangeRate.optional(),
});
