import { useId, useState } from "react";
import { formatIban, isNullish, nonNullish, type Option } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { AccountType, WALLET_CURRENCY } from "@usenullish/nullish-schema/db";
import { Field, FieldDescription, FieldLabel } from "~/ui/components/field";
import { Input } from "~/ui/components/input";
import { WalletFields } from "~/components/banking/form/wallet-fields";
import { CurrencyCombobox } from "~/components/core/currency-combobox";
import { AccountCombobox } from "~/components/settings/accounts/combobox/account-combobox";
import { useOptionalAccounts } from "~/context/contexts/accounts.context";
import { useOptionalAccountingSettings } from "~/context/contexts/accounting-settings.context";
import { useI18n } from "~/kit/i18n/i18n.context";
import { replacePlaceholders } from "~/kit/i18n/i18n.utils";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

const IBAN_PLACEHOLDER = "CH93 0076 2011 6238 5295 7";

const QR_IBAN_PLACEHOLDER = "CH44 3199 9123 0008 8901 2";

export const BankRelationFields = ({
  bankRelation,
  bankRelations = [],
}: {
  bankRelation?: Api["BankRelations"]["Client"]["BankRelation"];
  // The other accounts, to tell when a ledger account is already the one of another account.
  bankRelations?: Api["BankRelations"]["Client"]["GetBankRelationsResponse"]["data"];
}) => {
  const { i18n } = useI18n();
  const accounts = useOptionalAccounts();
  const accountingSettings = useOptionalAccountingSettings();
  const nameId = useId();
  const ibanId = useId();
  const invoiceIbanId = useId();
  const currencyId = useId();
  const accountId = useId();

  const [name, setName] = useState(bankRelation?.name ?? "");
  const [iban, setIban] = useState(
    isNullish(bankRelation?.iban) ? "" : formatIban(bankRelation.iban),
  );
  const [invoiceIban, setInvoiceIban] = useState(
    isNullish(bankRelation?.invoiceIban) ? "" : formatIban(bankRelation.invoiceIban),
  );
  const [currency, setCurrency] = useState<Option<string>>(
    bankRelation?.currency ?? accountingSettings?.baseCurrency,
  );

  const [selectedAccountId, setSelectedAccountId] = useState(bankRelation?.accountId);
  const sharedWith = bankRelations.find(
    ({ id, accountId: usedAccountId }) =>
      id !== bankRelation?.id && usedAccountId === selectedAccountId,
  );

  const notAssetAccountIds = (accounts ?? [])
    .filter(({ type }) => type !== AccountType.ASSET)
    .map(({ id }) => id);

  return (
    <>
      <Field>
        <FieldLabel htmlFor={nameId}>{i18n.core.label.name}</FieldLabel>
        <Input
          id={nameId}
          name="name"
          value={name}
          onChange={($event) => setName($event.target.value)}
          required
          {...testId(testIds.bankRelations.name)}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={currencyId}>{i18n.core.label.currency}</FieldLabel>
        <CurrencyCombobox
          id={currencyId}
          name="currency"
          value={currency}
          onValueChange={(code) => setCurrency(code ?? currency)}
        />
      </Field>

      {currency === WALLET_CURRENCY ? (
        <WalletFields bankRelation={bankRelation} />
      ) : (
        <>
          <Field>
            <FieldLabel htmlFor={ibanId}>{i18n.bank_relations.label.iban}</FieldLabel>
            <Input
              id={ibanId}
              name="iban"
              value={iban}
              onChange={($event) => setIban($event.target.value)}
              placeholder={IBAN_PLACEHOLDER}
              required
              {...testId(testIds.bankRelations.iban)}
            />
          </Field>

          <Field>
            <FieldLabel htmlFor={invoiceIbanId}>{i18n.bank_relations.label.qr_iban}</FieldLabel>
            <Input
              id={invoiceIbanId}
              name="invoiceIban"
              value={invoiceIban}
              onChange={($event) => setInvoiceIban($event.target.value)}
              placeholder={QR_IBAN_PLACEHOLDER}
            />
          </Field>
        </>
      )}

      <Field {...testId(testIds.bankRelations.account)}>
        <FieldLabel htmlFor={accountId}>{i18n.bank_relations.label.account}</FieldLabel>
        <AccountCombobox
          id={accountId}
          name="accountId"
          defaultAccountId={bankRelation?.accountId}
          excludedAccountIds={notAssetAccountIds}
          postableOnly
          onAccountChange={setSelectedAccountId}
        />
        {nonNullish(sharedWith) && (
          <FieldDescription>
            {replacePlaceholders(i18n.bank_relations.text.account_shared, {
              "{name}": sharedWith.name,
            })}
          </FieldDescription>
        )}
      </Field>
    </>
  );
};
