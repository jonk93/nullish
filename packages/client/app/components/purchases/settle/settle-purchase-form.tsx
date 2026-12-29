import { useActionState, useState, useId, type ReactNode } from "react";
import { Link } from "react-router";
import { convertUlpsToString, isNullish } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import { buildUseReconcileMovementWithPurchaseAction } from "~/context/form/reconcile-movement.form";
import { commonPaymentRate } from "@usenullish/nullish-schema/services";
import { planPurchasePayment, type PurchaseDifference } from "~/context/form/_purchase-payment";
import { useOptionalAccountingSettings } from "~/context/contexts/accounting-settings.context";
import { useOrganization } from "~/context/contexts/organization.context";
import {
  MovementExchangeRateField,
  walletExchangeRate,
} from "~/components/banking/reconcile/movement-exchange-rate-field";
import { Amount } from "~/components/core/amount";
import { AccountCombobox } from "~/components/settings/accounts/combobox/account-combobox";
import { PurchasePicker, type PurchaseChoice } from "./purchase-picker";
import { Button } from "~/ui/components/button";
import { Badge } from "~/ui/components/badge";
import { Field, FieldDescription, FieldLabel } from "~/ui/components/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { Input } from "~/ui/components/input";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useFormAction } from "~/kit/data/form.hooks";
import { useCurrencyDecimals } from "~/kit/data/currencies.hooks";
import { useFormatDate } from "~/kit/format/date.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { amountStep } from "~/kit/utils/amount.utils";
import { NO_SPIN_BUTTON_CLASS } from "~/kit/utils/input.utils";
import { BillingPath } from "~/navigation";

type BankMovement = Api["BankMovements"]["Client"]["BankMovement"];

export const SettlePurchaseForm = ({
  movement,
  suggestions,
  onDone,
  secondaryAction,
}: {
  movement: BankMovement;
  suggestions: PurchaseChoice[];
  onDone: () => void;
  secondaryAction?: (pending: boolean) => ReactNode;
}) => {
  const [items, setItems] = useState<PurchaseChoice[]>(() =>
    suggestions.length === 1 ? suggestions : [],
  );
  const { i18n } = useI18n();
  // Never substitute a different purchase when a suggestion disappears on revalidation.
  const stale = items.some(
    ({ purchase, remaining, reasons }) =>
      reasons &&
      !suggestions.some(
        (item) =>
          item.purchase.id === purchase.id &&
          item.purchase.version === purchase.version &&
          item.remaining === remaining,
      ),
  );
  const formatDate = useFormatDate();
  const { notifySuccess } = useNotify();
  const billing = BillingPath.create({ organizationId: useOrganization().id });
  const baseCurrency = useOptionalAccountingSettings()?.baseCurrency;
  const decimalsOf = useCurrencyDecimals();
  const id = useId();
  const first = items[0];
  const single = items.length === 1 && first?.purchase.currency === movement.currency;
  const difference = single && first ? -movement.amount - first.remaining : 0n;
  const [decision, setDecision] = useState<PurchaseDifference>();
  const choice = decision ?? (difference < 0n ? "part" : "account");
  const [accountId, setAccountId] = useState<string>();
  const [enteredRate, setRate] = useState<string>();
  const rate =
    enteredRate ??
    String(
      commonPaymentRate({ items, currency: movement.currency }) ??
        walletExchangeRate(movement.currency, baseCurrency) ??
        "",
    );
  const select = (selection: PurchaseChoice[]) => {
    setItems(selection);
    setDecision(undefined);
    setAccountId(undefined);
  };
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const setAmount = (key: string, amount: string) =>
    setAmounts((previous) => ({ ...previous, [key]: amount }));
  const payment = planPurchasePayment({
    movement,
    items,
    amounts,
    choice,
    exchangeRate: movement.currency === baseCurrency ? 1 : Number(rate),
    baseCurrency,
    decimalsOf,
  });
  const action = buildUseReconcileMovementWithPurchaseAction({
    bankMovementId: movement.id,
    payment,
  });
  const bookAction = useFormAction({
    action: async (args) => {
      const state = await action(args);
      if (state.name === "ready") {
        notifySuccess({ msg: i18n.bank_movements.toast.book_success });
        onDone();
      }
      return state;
    },
    errorMsg: i18n.bank_movements.toast.book_error,
  });
  const [, onAction, pending] = useActionState<FormState, FormData>(bookAction, INIT_FORM_STATE);

  const options: PurchaseDifference[] =
    difference < 0n ? ["part", "account", "correct"] : ["account", "correct"];
  const due = difference || payment?.difference || 0n;

  if (stale) {
    return (
      <Button
        variant="outline"
        type="button"
        onClick={() => {
          select([]);
          setAmounts({});
        }}
      >
        {i18n.purchases.action.reselect}
      </Button>
    );
  }

  return (
    <fieldset disabled={pending} className="flex flex-col gap-3">
      {items.length < 100 && (
        <PurchasePicker
          suggestions={suggestions}
          selected={items}
          onSelect={(item) => select([...items, item])}
        />
      )}
      <form onSubmit={buildFormSubmit({ onAction })} className="flex flex-col gap-4">
        {items.map(({ purchase, remaining, reasons }, index) => {
          const decimals = decimalsOf(purchase.currency);
          const full = isNullish(decimals)
            ? ""
            : convertUlpsToString({ ulps: remaining, decimals });
          const outstanding = payment?.outstanding[index];
          return (
            <div key={purchase.id} className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <Link
                  className="break-all underline underline-offset-2"
                  to={billing.to({ path: `/purchases/${purchase.id}` })}
                >
                  {purchase.supplier} · {formatDate(purchase.issuedOn)} {purchase.paymentReference}
                </Link>
                <Button
                  variant="ghost"
                  type="button"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    select(items.filter((item) => item.purchase.id !== purchase.id));
                    setAmount(purchase.id, "");
                  }}
                >
                  {i18n.core.action.clear}
                </Button>
              </div>
              <div>
                {i18n.purchases.label.remaining}{" "}
                <Amount amount={remaining} currencyCode={purchase.currency} />
              </div>
              {reasons && (
                <div className="flex flex-wrap gap-1">
                  {reasons.map((reason) => (
                    <Badge key={reason} variant="outline">
                      {i18n.purchases.reason[reason]}
                    </Badge>
                  ))}
                </div>
              )}
              {!single && (
                <Field>
                  <FieldLabel htmlFor={id + purchase.id}>
                    {i18n.purchases.label.apply_amount} ({purchase.currency})
                  </FieldLabel>
                  <div className="flex gap-2">
                    <Input
                      id={id + purchase.id}
                      type="number"
                      min={amountStep(decimals)}
                      max={full}
                      step={amountStep(decimals)}
                      value={amounts[purchase.id] ?? ""}
                      className={NO_SPIN_BUTTON_CLASS}
                      required
                      onChange={(event) => setAmount(purchase.id, event.target.value)}
                    />
                    <Button
                      variant="outline"
                      type="button"
                      onClick={() => setAmount(purchase.id, full)}
                    >
                      {i18n.purchases.action.full}
                    </Button>
                  </div>
                </Field>
              )}
              {!isNullish(outstanding) && (
                <div>
                  {i18n.purchases.label.after_payment}{" "}
                  <Amount amount={outstanding} currencyCode={purchase.currency} />
                </div>
              )}
            </div>
          );
        })}
        {due !== 0n && (
          <Field>
            <FieldLabel htmlFor={id}>
              {due > 0n ? i18n.purchases.label.paid_more : i18n.purchases.label.paid_less}{" "}
              <Amount amount={due > 0n ? due : -due} currencyCode={movement.currency} />
            </FieldLabel>
            {single && (
              <>
                <Select
                  items={options.map((value) => ({
                    value,
                    label: i18n.purchases.difference[value],
                  }))}
                  value={choice}
                  onValueChange={(value) => {
                    if (value) setDecision(value);
                  }}
                >
                  <SelectTrigger id={id}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {options.map((option) => (
                      <SelectItem key={option} value={option}>
                        {i18n.purchases.difference[option]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>{i18n.purchases.difference[`${choice}_hint`]}</FieldDescription>
              </>
            )}
          </Field>
        )}
        {payment && payment.difference !== 0n && (
          <Field>
            <FieldLabel htmlFor={id + "account"}>
              {i18n.purchases.label.difference_account}
            </FieldLabel>
            <AccountCombobox
              id={id + "account"}
              name="differenceAccountId"
              defaultAccountId={accountId}
              onAccountChange={setAccountId}
              postableOnly
              excludedAccountIds={items.map(({ purchase }) => purchase.clearingAccountId)}
            />
          </Field>
        )}
        {items.length > 0 && (
          <MovementExchangeRateField
            movement={movement}
            rate={{ value: rate, onChange: setRate }}
          />
        )}
        {items.some(({ purchase }) => purchase.currency !== movement.currency) && (
          <FieldDescription>{i18n.purchases.difference.exchange_hint}</FieldDescription>
        )}
        {payment && payment.fx !== 0n && (
          <div role="status" className="font-medium">
            {payment.fx > 0n
              ? i18n.system_accounts.purpose.exchange_rate_losses
              : i18n.system_accounts.purpose.exchange_rate_gains}{" "}
            <Amount
              amount={payment.fx > 0n ? payment.fx : -payment.fx}
              currencyCode={baseCurrency}
            />
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {secondaryAction?.(pending)}
          {items.length > 0 && (
            <Button
              type="submit"
              disabled={pending || !payment || (payment.difference !== 0n && !accountId)}
            >
              {pending
                ? i18n.bank_movements.state.booking
                : i18n.bank_movements.action.book_payment}
            </Button>
          )}
        </div>
      </form>
    </fieldset>
  );
};
