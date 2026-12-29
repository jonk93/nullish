import { convertUlpsToString, isNullish, toLocalDateString } from "@usenullish/nullish-common";
import { isPaymentAccount } from "@usenullish/nullish-schema/db";
import { useId, useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { Button } from "~/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "~/ui/components/field";
import { Input } from "~/ui/components/input";
import { InvoicePaymentAccountField } from "./invoice-payment-account-field";
import { CurrencyFields } from "~/components/core/currency-fields";
import { useInvoiceAmounts } from "~/context/contexts/invoice.context";
import { useCurrencyDecimals } from "~/kit/data/currencies.hooks";
import { amountStep } from "~/kit/utils/amount.utils";
import { NO_SPIN_BUTTON_CLASS } from "~/kit/utils/input.utils";
import { useI18n } from "~/kit/i18n/i18n.context";
import { buildFormSubmit } from "~/kit/utils/form.utils";

export const PayInvoiceForm = ({
  currency,
  bankRelations,
  onAction,
  pending,
}: {
  currency: Api["Invoices"]["Client"]["Invoice"]["currency"];
  bankRelations: Api["BankRelations"]["Client"]["GetBankRelationsResponse"]["data"];
  onAction: (payload: FormData) => void;
  pending: boolean;
}) => {
  const { i18n } = useI18n();
  const decimalsOf = useCurrencyDecimals();
  const amountId = useId();
  const validOnId = useId();
  const [today] = useState(() => toLocalDateString(new Date()));
  const { balance } = useInvoiceAmounts();

  const accounts = bankRelations.filter(
    (relation) => relation.currency === currency && isPaymentAccount(relation),
  );

  const [decimals, setDecimals] = useState(() => decimalsOf(currency));

  const [defaultAmount] = useState(() =>
    isNullish(decimals) ? undefined : convertUlpsToString({ ulps: balance.remaining, decimals }),
  );

  return (
    <form onSubmit={buildFormSubmit({ onAction })} className="mx-auto w-full max-w-2xl py-10">
      <FieldGroup>
        <h1 className="text-xs font-medium">{i18n.invoices.text.pay_title}</h1>

        <div className="grid grid-cols-2 gap-4">
          <Field>
            <FieldLabel htmlFor={validOnId}>{i18n.core.label.date}</FieldLabel>
            <Input id={validOnId} name="validOn" type="date" defaultValue={today} />
          </Field>

          <InvoicePaymentAccountField name="bankRelationId" relations={accounts} />
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field>
            <FieldLabel htmlFor={amountId}>{i18n.core.label.amount}</FieldLabel>
            <Input
              id={amountId}
              name="amount"
              type="number"
              step={amountStep(decimals)}
              min="0"
              defaultValue={defaultAmount}
              className={NO_SPIN_BUTTON_CLASS}
              required
            />
          </Field>

          <div className="md:col-span-2">
            <CurrencyFields defaultCurrency={currency} onDecimalsChange={setDecimals} />
          </div>
        </div>

        <Field>
          <Button type="submit" disabled={pending}>
            {pending ? i18n.invoices.state.paying : i18n.invoices.action.pay}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  );
};
