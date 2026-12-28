import { DateCodec } from "@usenullish/nullish-common";
import { ServicesSchema } from "../../services";

export const SyncBankRelationRequestSchema =
  ServicesSchema.BankingSchema.SyncWalletArgsSchema.extend({ startOn: DateCodec.optional() });

export const SyncBankRelationResponseSchema = ServicesSchema.BankingSchema.SyncWalletResultSchema;
