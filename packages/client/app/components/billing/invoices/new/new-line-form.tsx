import { useId, useState } from "react";
import { convertUlpsToString, isNullish, nonNullish } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import {
  INVOICE_LINE_VAT_TYPES,
  INVOICE_RESERVED_ACCOUNT_PURPOSES,
  InvoiceLineType,
} from "@usenullish/nullish-schema/db";
import { Button } from "~/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "~/ui/components/field";
import { Input } from "~/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { AccountCombobox } from "~/components/settings/accounts/combobox/account-combobox";
import { VatRateSelect } from "~/components/settings/vat/rates/select/vat-rate-select";
import { Amount } from "~/components/core/amount";
import { useOptionalAccounts } from "~/context/contexts/accounts.context";
import { useInvoiceSummary } from "~/context/contexts/invoice.context";
import { useFormatDate } from "~/kit/format/date.hooks";
import { isVatRateUsableOn } from "~/kit/utils/vat-rates.utils";
import { useCurrencyDecimals } from "~/kit/data/currencies.hooks";
import { amountStep } from "~/kit/utils/amount.utils";
import { useI18n } from "~/kit/i18n/i18n.context";
import { NO_SPIN_BUTTON_CLASS } from "~/kit/utils/input.utils";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

export const NewLineForm = ({
  systemAccounts,
  vatRates,
  vatMethods,
  periods,
  onAction,
  pending,
}: {
  systemAccounts: Api["SystemAccounts"]["Client"]["SystemAccount"][];
  vatRates: Api["VatRates"]["Client"]["VatRate"][];
  vatMethods: Api["VatMethods"]["Client"]["VatMethod"][];
  periods: Api["Periods"]["Client"]["Period"][];
  onAction: (payload: FormData) => void;
  pending: boolean;
}) => {
  const { i18n } = useI18n();
  const {
    invoice: { currency, issueOn },
    availableCredits = [],
  } = useInvoiceSummary();
  const formatDate = useFormatDate();
  const accounts = useOptionalAccounts();
  const decimalsOf = useCurrencyDecimals();
  const typeId = useId();
  const descriptionId = useId();
  const quantityId = useId();
  const unitPriceId = useId();
  const vatRateId = useId();
  const accountId = useId();

  const [type, setType] = useState<InvoiceLineType>(InvoiceLineType.ITEM);
  const setOff = type === InvoiceLineType.SETOFF;
  const [postingId, setPostingId] = useState<string | null>(null);
  const credit = availableCredits.find((credit) => credit.postingId === postingId);
  const reservedAccounts = systemAccounts
    .filter(({ purpose }) => INVOICE_RESERVED_ACCOUNT_PURPOSES.includes(purpose))
    .map(({ accountId }) => accountId);

  const credits = availableCredits.map(
    ({ postingId, accountId, validOn, number, description, remaining }) => ({
      value: postingId,
      label: (
        <span>
          #{number} · {formatDate(validOn)} · {accounts?.find(({ id }) => id === accountId)?.code} ·{" "}
          {description && `${description} · `}
          <Amount amount={remaining} currencyCode={currency} />
        </span>
      ),
    }),
  );

  const usableVatRates = vatRates.filter((rate) =>
    isVatRateUsableOn({
      rate,
      date: issueOn,
      vatMethods,
      periods,
      allowedTypes: INVOICE_LINE_VAT_TYPES,
    }),
  );

  const decimals = decimalsOf(currency);

  const types = Object.values(InvoiceLineType).map((value) => ({
    value,
    label: i18n.lines.type[value],
  }));

  return (
    <form onSubmit={buildFormSubmit({ onAction })} className="mx-auto w-full max-w-2xl py-10">
      {nonNullish(decimals) && <input type="hidden" name="decimals" value={decimals} />}

      <FieldGroup>
        <h1 className="text-xs font-medium">{i18n.lines.action.create}</h1>

        <Field>
          <FieldLabel htmlFor={typeId}>{i18n.core.label.type}</FieldLabel>
          <Select
            items={types}
            name="type"
            value={type}
            onValueChange={(value) => setType(value ?? InvoiceLineType.ITEM)}
            required
          >
            <SelectTrigger id={typeId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {types.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

        <Field>
          <FieldLabel htmlFor={descriptionId}>{i18n.core.label.description}</FieldLabel>
          <Input
            id={descriptionId}
            name="description"
            required
            {...testId(testIds.lines.description)}
          />
        </Field>

        {setOff ? (
          <Field>
            <FieldLabel htmlFor={accountId}>{i18n.lines.label.setoff_credit}</FieldLabel>
            {credits.length === 0 ? (
              <p className="text-xs text-muted-foreground">{i18n.lines.text.no_credit}</p>
            ) : (
              <>
                <Select
                  items={credits}
                  name="setOffPostingId"
                  value={postingId}
                  onValueChange={setPostingId}
                  required
                >
                  <SelectTrigger id={accountId} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {credits.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <input type="hidden" name="accountId" value={credit?.accountId ?? ""} />
                <p className="text-xs text-muted-foreground">{i18n.lines.text.setoff_hint}</p>
              </>
            )}
          </Field>
        ) : (
          <>
            <Field>
              <FieldLabel htmlFor={vatRateId}>{i18n.invoices.label.vat_rate}</FieldLabel>
              <VatRateSelect
                id={vatRateId}
                name="vatRateId"
                vatRates={usableVatRates}
                defaultValue={null}
                emptyLabel={i18n.lines.label.invoice_vat_rate}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={accountId}>{i18n.journal.label.account}</FieldLabel>
              <AccountCombobox
                id={accountId}
                name="accountId"
                postableOnly
                required={false}
                excludedAccountIds={reservedAccounts}
                placeholder={i18n.lines.label.invoice_account}
              />
            </Field>
          </>
        )}

        <div className="grid grid-cols-2 gap-4">
          {setOff ? (
            <input type="hidden" name="quantity" value="1" />
          ) : (
            <Field>
              <FieldLabel htmlFor={quantityId}>{i18n.lines.label.quantity}</FieldLabel>
              <Input
                id={quantityId}
                name="quantity"
                type="number"
                className={NO_SPIN_BUTTON_CLASS}
                step="0.001"
                min="0"
                required
                {...testId(testIds.lines.quantity)}
              />
            </Field>
          )}

          <Field>
            <FieldLabel htmlFor={unitPriceId}>
              {setOff ? i18n.lines.label.amount : i18n.lines.label.unit_price} ({currency})
            </FieldLabel>
            <Input
              key={setOff ? postingId : "price"}
              id={unitPriceId}
              name="unitPrice"
              type="number"
              className={NO_SPIN_BUTTON_CLASS}
              step={amountStep(decimals)}
              min={setOff && nonNullish(decimals) ? 10 ** -decimals : 0}
              max={
                setOff && nonNullish(credit) && nonNullish(decimals)
                  ? convertUlpsToString({ ulps: credit.remaining, decimals })
                  : undefined
              }
              required
              {...testId(testIds.lines.unitPrice)}
            />
          </Field>
        </div>

        <Field>
          <Button
            type="submit"
            disabled={pending || (setOff && isNullish(credit))}
            {...testId(testIds.lines.create)}
          >
            {pending ? i18n.lines.state.creating : i18n.lines.action.create}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  );
};
