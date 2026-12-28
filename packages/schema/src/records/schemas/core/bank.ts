import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-orm/zod";
import { BankRelationsSchema } from "../../../db/schemas/core/bank";
import {
  INSERT_OMIT_FIELDS,
  ORGANIZATION_ID_OMIT_FIELD,
  UPDATE_OMIT_FIELDS,
  UPDATE_REQUIRED_FIELDS,
} from "../../../primitives";
import { IbanSchema } from "../_iban";
import { WalletAddressSchema, WalletChainIdSchema } from "../_wallet";

export { EvmAddressSchema, TxHashSchema } from "../_wallet";

const refineBankRelations = {
  iban: IbanSchema.nullable(),
  invoiceIban: IbanSchema.nullable(),
  walletAddress: WalletAddressSchema.nullable(),
  walletChainId: WalletChainIdSchema.nullable(),
};

export const SelectBankRelationsSchema = createSelectSchema(
  BankRelationsSchema,
  refineBankRelations,
);
export const InsertBankRelationsSchema = createInsertSchema(
  BankRelationsSchema,
  refineBankRelations,
)
  .omit({
    ...ORGANIZATION_ID_OMIT_FIELD,
    ...INSERT_OMIT_FIELDS,
    autoReconcileBy: true,
    walletStartOn: true,
  })
  .partial({ iban: true, invoiceIban: true, walletAddress: true, walletChainId: true });
export const UpdateBankRelationsSchema = createUpdateSchema(
  BankRelationsSchema,
  refineBankRelations,
)
  .omit({
    ...ORGANIZATION_ID_OMIT_FIELD,
    ...UPDATE_OMIT_FIELDS,
    autoReconcileBy: true,
    walletStartOn: true,
  })
  .partial()
  .required(UPDATE_REQUIRED_FIELDS);
