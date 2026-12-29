import * as z from "zod";
import { BigIntCodec } from "@usenullish/nullish-common";
import { RecordsSchema } from "../../records";
import { ServicesSchema } from "../../services";
import { withAuditFieldsCodecs } from "./_audit";
import { BankMovementSchema } from "./bank-movements";
import { JournalFileSchema } from "./journal+files";

const Records = RecordsSchema.Billing.PurchasesSchema;
const Services = ServicesSchema.PurchasesSchema;

// A document date is a calendar day, represented in memory by midnight UTC.
const DateCodec = z.codec(z.strictObject({ __date__: z.iso.date() }), z.date(), {
  decode: ({ __date__ }) => new Date(__date__),
  encode: (day) => ({ __date__: day.toISOString().slice(0, 10) }),
});

const Amount = BigIntCodec.describe("In the smallest unit of the currency, VAT included");

export const PurchaseSchema = withAuditFieldsCodecs(Records.SelectPurchasesSchema).extend({
  issuedOn: DateCodec,
  dueOn: DateCodec.nullable(),
  amount: Amount,
});

export const PurchaseSettlementSchema = withAuditFieldsCodecs(
  Records.SelectPurchaseSettlementsSchema,
).extend({
  amount: Amount,
  bookedOn: DateCodec,
  bankRelationId: BankMovementSchema.shape.bankRelationId,
});

export const PurchaseSummarySchema = z.strictObject({
  purchase: PurchaseSchema,
  settled: Amount,
  remaining: Amount,
  files: z.array(JournalFileSchema),
  settlements: z.array(PurchaseSettlementSchema),
});

export const CreatePurchaseRequestSchema = Services.CreatePurchaseArgsSchema.extend({
  issuedOn: DateCodec,
  dueOn: DateCodec.nullable().optional(),
  amount: Amount,
});

export const UpdatePurchaseRequestSchema = Services.UpdatePurchaseArgsSchema.extend({
  issuedOn: DateCodec.optional(),
  dueOn: DateCodec.nullable().optional(),
  amount: Amount.optional(),
});

export const GetPurchasesFiltersSchema = Services.ListPurchasesArgsSchema;

// In a URL a boolean is text.
export const GetPurchasesFiltersQuerySchema = z.strictObject({
  status: GetPurchasesFiltersSchema.shape.status,
  search: GetPurchasesFiltersSchema.shape.search,
  limit: z.coerce.number().pipe(GetPurchasesFiltersSchema.shape.limit.unwrap()).optional(),
  offset: z.coerce.number().pipe(GetPurchasesFiltersSchema.shape.offset.unwrap()).optional(),
  paid: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});

export const GetPurchasesResponseSchema = z.strictObject({
  data: z.array(PurchaseSummarySchema),
});

export const PurchaseResponseSchema = z.strictObject({
  purchase: PurchaseSummarySchema,
});

// The open purchases a movement could pay.
export const PurchaseMatchSchema = Services.PurchaseMatchSchema.extend({
  purchase: PurchaseSchema,
  remaining: Amount,
});

export const GetPurchaseMatchesResponseSchema = z.strictObject({
  data: z.array(PurchaseMatchSchema),
});

// The unreconciled movements which could pay a purchase.
export const MovementMatchSchema = Services.MovementMatchSchema.extend({
  movement: BankMovementSchema,
});

export const GetMovementMatchesResponseSchema = z.strictObject({
  data: z.array(MovementMatchSchema),
});
