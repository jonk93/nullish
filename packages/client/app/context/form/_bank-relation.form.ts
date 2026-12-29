import { isNullish } from "@usenullish/nullish-common";
import { readTextFormField } from "~/context/form/_contact-details.form";
import { normalizeIban } from "~/context/form/_iban.form";

const readWalletChainId = ({ formData }: { formData: FormData }) => {
  const walletChainId = readTextFormField({ formData, key: "walletChainId" });
  return isNullish(walletChainId) ? null : Number(walletChainId);
};

export const readBankRelationFormFields = ({ formData }: { formData: FormData }) => ({
  name: formData.get("name"),
  iban: normalizeIban(readTextFormField({ formData, key: "iban" })),
  invoiceIban: normalizeIban(readTextFormField({ formData, key: "invoiceIban" })),
  walletAddress: readTextFormField({ formData, key: "walletAddress" }),
  cardLast4: readTextFormField({ formData, key: "cardLast4" }),
  walletChainId: readWalletChainId({ formData }),
  walletSavings: formData.get("walletSavings") === "true",
  autoReconcile: formData.get("autoReconcile") === "true",
  currency: formData.get("currency"),
  accountId: formData.get("accountId"),
});
