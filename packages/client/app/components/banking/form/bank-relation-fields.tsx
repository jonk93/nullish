import { useId, useState } from "react";
import { formatIban, isNullish, nonNullish, type Option } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { AccountType, WALLET_CURRENCY } from "@usenullish/nullish-schema/db";
import { Field, FieldDescription, FieldLabel } from "~/ui/components/field";
import { Input } from "~/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { WalletFields } from "~/components/banking/form/wallet-fields";
import { CurrencyCombobox } from "~/components/core/currency-combobox";
import { AccountCombobox } from "~/components/settings/accounts/combobox/account-combobox";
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
  const accountingSettings = useOptionalAccountingSettings();
  const nameId = useId();
  const ibanId = useId();
  const invoiceIbanId = useId();
  const currencyId = useId();
  const accountId = useId();

  const [iban, setIban] = useState(
    isNullish(bankRelation?.iban) ? "" : formatIban(bankRelation.iban),
  );
  const [invoiceIban, setInvoiceIban] = useState(
    isNullish(bankRelation?.invoiceIban) ? "" : formatIban(bankRelation.invoiceIban),
  );
  const [currency, setCurrency] = useState<Option<string>>(
    bankRelation?.currency ?? accountingSettings?.baseCurrency,
  );
  const kinds = [
    { value: "bank", label: i18n.bank_relations.label.kind_bank },
    { value: "card", label: i18n.bank_relations.label.kind_card },
  ];
  const [card, setCard] = useState(nonNullish(bankRelation?.cardLast4));
  const kindId = useId();
  const cardLast4Id = useId();
  const wallet = currency === WALLET_CURRENCY;

  const [selectedAccountId, setSelectedAccountId] = useState(bankRelation?.accountId);
  const sharedWith = bankRelations.find(
    ({ id, accountId: usedAccountId }) =>
      id !== bankRelation?.id && usedAccountId === selectedAccountId,
  );

  const accountType = card ? AccountType.LIABILITY : AccountType.ASSET;

  return (
    <>
      <Field>
        <FieldLabel htmlFor={nameId}>{i18n.core.label.name}</FieldLabel>
        <Input
          id={nameId}
          name="name"
          defaultValue={bankRelation?.name ?? ""}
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
          filter={({ currency }) => !card || currency.code !== WALLET_CURRENCY}
          onValueChange={(code) => setCurrency(code ?? currency)}
        />
      </Field>

      {!wallet && isNullish(bankRelation) && (
        <Field>
          <FieldLabel htmlFor={kindId}>{i18n.bank_relations.label.kind}</FieldLabel>
          <Select
            items={kinds}
            value={card ? "card" : "bank"}
            onValueChange={(value) => {
              setCard(value === "card");
              setSelectedAccountId(undefined);
            }}
          >
            <SelectTrigger id={kindId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {kinds.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}

      {wallet ? (
        <WalletFields bankRelation={bankRelation} />
      ) : card ? (
        <Field>
          <FieldLabel htmlFor={cardLast4Id}>{i18n.bank_relations.label.card_last4}</FieldLabel>
          <Input
            id={cardLast4Id}
            name="cardLast4"
            defaultValue={bankRelation?.cardLast4 ?? ""}
            placeholder="1234"
            pattern="[0-9]{4}"
            inputMode="numeric"
            maxLength={4}
            autoComplete="off"
            data-1p-ignore
            data-lpignore="true"
            required
          />
        </Field>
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
          key={accountType}
          defaultAccountId={bankRelation?.accountId}
          filter={({ account }) => account.type === accountType}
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
