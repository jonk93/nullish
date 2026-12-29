import type { PurchaseDefaults } from "~/lib/utils/purchase";
import { useId, useState } from "react";
import {
  convertUlpsToString,
  isNullish,
  nonNullish,
  toLocalDateString,
} from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import {
  ATTACHMENT_CONTENT_TYPES,
  PurchaseKind,
  purchaseKind,
} from "@usenullish/nullish-schema/db";
import { Field, FieldDescription, FieldLabel } from "~/ui/components/field";
import { Checkbox } from "~/ui/components/checkbox";
import { Input } from "~/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { CurrencyFields } from "~/components/core/currency-fields";
import { FileInput } from "~/components/core/file-input";
import { InputDate } from "~/components/core/input-date";
import { AccountCombobox } from "~/components/settings/accounts/combobox/account-combobox";
import { VatRateSelect } from "~/components/settings/vat/rates/select/vat-rate-select";
import { useOptionalAccountingSettings } from "~/context/contexts/accounting-settings.context";
import { useCurrencyDecimals } from "~/kit/data/currencies.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";
import { amountStep } from "~/kit/utils/amount.utils";
import { NO_SPIN_BUTTON_CLASS } from "~/kit/utils/input.utils";
import { isVatRateUsableOn } from "~/kit/utils/vat-rates.utils";

type Purchase = Api["Purchases"]["Client"]["Purchase"];

export const PurchaseFields = ({
  purchase,
  defaults = {},
  // Once a movement has paid a part, how the purchase was booked no longer changes.
  settled = false,
  vatRates,
  vatMethods,
  periods,
}: {
  purchase?: Purchase;
  defaults?: PurchaseDefaults;
  settled?: boolean;
  vatRates: Api["VatRates"]["Client"]["VatRate"][];
  vatMethods: Api["VatMethods"]["Client"]["VatMethod"][];
  periods: Api["Periods"]["Client"]["Period"][];
}) => {
  const { i18n } = useI18n();
  const accountingSettings = useOptionalAccountingSettings();
  const decimalsOf = useCurrencyDecimals();

  const supplierId = useId();
  const descriptionId = useId();
  const kindId = useId();
  const issuedOnId = useId();
  const dueOnId = useId();
  const amountId = useId();
  const expenseAccountId = useId();
  const vatRateId = useId();
  const paymentReferenceId = useId();
  const fileId = useId();
  const movementId = useId();

  const kinds = [
    { value: PurchaseKind.INVOICE, label: i18n.purchases.label.kind_invoice },
    { value: PurchaseKind.PAID_EXPENSE, label: i18n.purchases.label.kind_paid },
  ];

  const [kind, setKind] = useState(
    purchase ? purchaseKind(purchase) : (defaults.kind ?? PurchaseKind.INVOICE),
  );
  const [issuedOn, setIssuedOn] = useState(
    () =>
      (purchase?.issuedOn ?? defaults.issuedOn)?.toISOString().slice(0, 10) ??
      toLocalDateString(new Date()),
  );

  const initialCurrency =
    purchase?.currency ?? defaults.currency ?? accountingSettings?.baseCurrency;
  const [decimals, setDecimals] = useState(decimalsOf(initialCurrency));

  const initialAmount = purchase?.amount ?? defaults.amount;

  const validRates = vatRates.filter((rate) =>
    isVatRateUsableOn({ rate, date: issuedOn, vatMethods, periods }),
  );

  return (
    <>
      <input type="hidden" name="kind" value={kind} />

      <Field>
        <FieldLabel htmlFor={supplierId}>{i18n.purchases.label.supplier}</FieldLabel>
        <Input
          id={supplierId}
          name="supplier"
          defaultValue={purchase?.supplier ?? defaults.supplier ?? ""}
          maxLength={200}
          required
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={descriptionId}>{i18n.purchases.label.description}</FieldLabel>
        <Input
          id={descriptionId}
          name="description"
          defaultValue={purchase?.description ?? ""}
          maxLength={500}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={kindId}>{i18n.purchases.label.kind}</FieldLabel>
        <Select
          items={kinds}
          value={kind}
          onValueChange={(value) => {
            if (value) setKind(value);
          }}
          disabled={settled}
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
        <FieldDescription>
          {kind === PurchaseKind.PAID_EXPENSE
            ? i18n.purchases.text.kind_paid_hint
            : i18n.purchases.text.kind_invoice_hint}
        </FieldDescription>
      </Field>

      <div className="grid grid-cols-2 gap-4">
        <Field>
          <FieldLabel htmlFor={issuedOnId}>{i18n.purchases.label.issued_on}</FieldLabel>
          <InputDate
            id={issuedOnId}
            name="issuedOn"
            value={issuedOn}
            onChange={($event) => setIssuedOn($event.target.value)}
            required
          />
        </Field>

        {kind === PurchaseKind.INVOICE && (
          <Field>
            <FieldLabel htmlFor={dueOnId}>{i18n.purchases.label.due_on}</FieldLabel>
            <InputDate
              id={dueOnId}
              name="dueOn"
              defaultValue={purchase?.dueOn?.toISOString().slice(0, 10) ?? ""}
            />
          </Field>
        )}
      </div>

      <Field>
        <FieldLabel htmlFor={amountId}>{i18n.purchases.label.amount}</FieldLabel>
        <Input
          id={amountId}
          name="amount"
          type="number"
          step={amountStep(decimals)}
          min={amountStep(decimals)}
          className={NO_SPIN_BUTTON_CLASS}
          defaultValue={
            isNullish(initialAmount) || isNullish(decimals)
              ? ""
              : convertUlpsToString({ ulps: initialAmount, decimals })
          }
          required
        />
      </Field>

      {settled ? (
        <>
          <input type="hidden" name="decimals" value={decimals ?? 2} />
          <input type="hidden" name="currency" value={purchase?.currency} />
          <input type="hidden" name="exchangeRate" value={purchase?.exchangeRate} />
        </>
      ) : (
        <CurrencyFields
          defaultCurrency={initialCurrency}
          defaultExchangeRate={purchase?.exchangeRate}
          onDecimalsChange={setDecimals}
        />
      )}

      <Field>
        <FieldLabel htmlFor={expenseAccountId}>{i18n.purchases.label.expense_account}</FieldLabel>
        <AccountCombobox
          id={expenseAccountId}
          name="expenseAccountId"
          defaultAccountId={purchase?.expenseAccountId}
          postableOnly
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={vatRateId}>{i18n.purchases.label.vat_rate}</FieldLabel>
        <VatRateSelect
          id={vatRateId}
          name="vatRateId"
          vatRates={validRates}
          defaultValue={purchase?.vatRateId ?? null}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={paymentReferenceId}>
          {i18n.purchases.label.payment_reference}
        </FieldLabel>
        <Input
          id={paymentReferenceId}
          name="paymentReference"
          defaultValue={purchase?.paymentReference ?? ""}
          maxLength={200}
        />
        <FieldDescription>{i18n.purchases.text.payment_reference_hint}</FieldDescription>
      </Field>

      {isNullish(purchase) && (
        <Field>
          <FieldLabel htmlFor={fileId}>{i18n.purchases.label.file}</FieldLabel>
          <FileInput
            id={fileId}
            name="file"
            accept={ATTACHMENT_CONTENT_TYPES.join(",")}
            required={false}
          />
          <FieldDescription>{i18n.files.toast.not_accepted}</FieldDescription>
        </Field>
      )}
      {nonNullish(defaults.movementId) && (
        <Field>
          <FieldLabel htmlFor={movementId}>
            <Checkbox
              id={movementId}
              name="movementId"
              value={defaults.movementId}
              defaultChecked
            />
            {i18n.purchases.label.settle_now}
          </FieldLabel>
          <FieldDescription>{i18n.purchases.text.settle_now_hint}</FieldDescription>
        </Field>
      )}
    </>
  );
};
