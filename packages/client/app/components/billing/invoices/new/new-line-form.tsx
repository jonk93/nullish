import { useId, useState } from "react";
import { nonNullish, toLocalDateString } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { AccountType, InvoiceLineType } from "@usenullish/nullish-schema/db";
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
import { isLineVatRateUsableOn } from "~/kit/utils/vat-rates.utils";
import { useCurrencyDecimals } from "~/kit/data/currencies.hooks";
import { amountStep } from "~/kit/utils/amount.utils";
import { useI18n } from "~/kit/i18n/i18n.context";
import { NO_SPIN_BUTTON_CLASS } from "~/kit/utils/input.utils";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

export const NewLineForm = ({
  invoice: { currency, issueOn },
  vatRates,
  vatMethods,
  periods,
  onAction,
  pending,
}: {
  invoice: Pick<Api["Invoices"]["Client"]["Invoice"], "currency" | "issueOn">;
  vatRates: Api["VatRates"]["Client"]["VatRate"][];
  vatMethods: Api["VatMethods"]["Client"]["VatMethod"][];
  periods: Api["Periods"]["Client"]["Period"][];
  onAction: (payload: FormData) => void;
  pending: boolean;
}) => {
  const { i18n } = useI18n();
  const decimalsOf = useCurrencyDecimals();
  const typeId = useId();
  const descriptionId = useId();
  const quantityId = useId();
  const unitPriceId = useId();
  const vatRateId = useId();
  const accountId = useId();

  const [type, setType] = useState<InvoiceLineType>(InvoiceLineType.ITEM);
  const setOff = type === InvoiceLineType.SETOFF;

  const usableVatRates = vatRates.filter((rate) =>
    isLineVatRateUsableOn({ rate, date: toLocalDateString(issueOn), vatMethods, periods }),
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

        <div className="grid grid-cols-2 gap-4">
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

          <Field>
            <FieldLabel htmlFor={unitPriceId}>
              {i18n.lines.label.unit_price} ({currency})
            </FieldLabel>
            <Input
              id={unitPriceId}
              name="unitPrice"
              type="number"
              className={NO_SPIN_BUTTON_CLASS}
              step={amountStep(decimals)}
              min="0"
              required
              {...testId(testIds.lines.unitPrice)}
            />
          </Field>
        </div>

        {setOff ? (
          <p className="text-xs text-muted-foreground">{i18n.lines.text.setoff_hint}</p>
        ) : (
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
        )}

        <Field>
          <FieldLabel htmlFor={accountId}>
            {setOff ? i18n.lines.label.setoff_account : i18n.journal.label.account}
          </FieldLabel>
          <AccountCombobox
            key={type}
            id={accountId}
            name="accountId"
            postableOnly
            required={setOff}
            filter={({ account }) => !setOff || account.type === AccountType.LIABILITY}
            placeholder={setOff ? undefined : i18n.lines.label.invoice_account}
          />
        </Field>

        <Field>
          <Button type="submit" disabled={pending} {...testId(testIds.lines.create)}>
            {pending ? i18n.lines.state.creating : i18n.lines.action.create}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  );
};
