import type { ReactNode } from "react";
import { isNullish, type Nullable } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { RecordsSchema } from "@usenullish/nullish-schema/records";
import { WALLET_CHAINS } from "@usenullish/nullish-schema/db";

// Links an address or a transaction of a wallet to the explorer of its chain. Anything else, or a
// value of another shape, is shown as is.
export const WalletExplorerLink = ({
  bankRelation,
  type,
  value,
}: {
  bankRelation?: Pick<Api["BankRelations"]["Client"]["BankRelation"], "walletChainId">;
  type: "address" | "tx";
  value: Nullable<string>;
}): ReactNode => {
  const { TxHashSchema, EvmAddressSchema } = RecordsSchema.Core.BankSchema;
  const schema = type === "tx" ? TxHashSchema : EvmAddressSchema;

  if (
    isNullish(value) ||
    isNullish(bankRelation?.walletChainId) ||
    !schema.safeParse(value).success
  ) {
    return value;
  }

  return (
    <a
      href={`${WALLET_CHAINS[bankRelation.walletChainId].explorer}/${type}/${value}`}
      target="_blank"
      rel="noopener noreferrer"
      className="underline underline-offset-2"
    >
      {value}
    </a>
  );
};
