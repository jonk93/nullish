import { useActionState, useId, useState, type ReactNode } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import {
  buildUseReconcileMovementWithPurchaseAction,
  type PurchaseDifference,
} from "~/context/form/reconcile-movement.form";
import { MovementExchangeRateField } from "~/components/banking/reconcile/movement-exchange-rate-field";
import { Amount } from "~/components/core/amount";
import { AccountCombobox } from "~/components/settings/accounts/combobox/account-combobox";
import { Button } from "~/ui/components/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "~/ui/components/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useFormAction } from "~/kit/data/form.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";

type BankMovement = Api["BankMovements"]["Client"]["BankMovement"];
type Purchase = Api["Purchases"]["Client"]["Purchase"];

// Books a movement as the payment of a purchase. When the movement pays more or less than what
// remains due, in the same currency, the difference is decided here: the purchase is corrected,
// the difference goes on an account, or the movement pays only a part. Between two currencies
// the difference is an exchange gain or loss, booked as such.
export const SettlePurchaseForm = ({
  movement,
  purchase,
  remaining,
  onDone,
  secondaryAction,
}: {
  movement: BankMovement;
  purchase: Purchase;
  remaining: bigint;
  onDone: () => void;
  secondaryAction?: (pending: boolean) => ReactNode;
}) => {
  const { i18n } = useI18n();
  const { notifySuccess } = useNotify();
  const differenceId = useId();
  const differenceAccountId = useId();

  const paid = -movement.amount;
  const comparable = movement.currency === purchase.currency;
  const difference = comparable ? paid - remaining : 0n;

  const options: { value: PurchaseDifference; label: string }[] = [
    { value: "correct", label: i18n.purchases.difference.correct },
    { value: "account", label: i18n.purchases.difference.account },
    ...(difference < 0n ? [{ value: "part" as const, label: i18n.purchases.difference.part }] : []),
  ];

  // Paid more: most often a tip, part of the expense. Paid less: most often a first instalment.
  const [choice, setChoice] = useState<PurchaseDifference>(difference < 0n ? "part" : "correct");

  const reconcileAction = buildUseReconcileMovementWithPurchaseAction({
    bankMovementId: movement.id,
    purchaseId: purchase.id,
    paid,
    settled: purchase.amount - remaining,
    comparable,
  });

  const bookAction = useFormAction({
    action: async (args) => {
      const state = await reconcileAction(args);

      if (state.name === "ready") {
        notifySuccess({ msg: i18n.bank_movements.toast.book_success });
        onDone();
      }

      return state;
    },
    errorMsg: i18n.bank_movements.toast.book_error,
  });

  const [, onAction, pending] = useActionState<FormState, FormData>(bookAction, INIT_FORM_STATE);

  return (
    <form onSubmit={buildFormSubmit({ onAction })} className="flex flex-col gap-4">
      <FieldGroup>
        {difference !== 0n && (
          <>
            <input type="hidden" name="difference" value={choice} />

            <Field>
              <FieldLabel htmlFor={differenceId}>
                {difference > 0n ? i18n.purchases.label.paid_more : i18n.purchases.label.paid_less}{" "}
                <span className="tabular-nums">
                  <Amount
                    amount={difference > 0n ? difference : -difference}
                    currencyCode={movement.currency}
                  />
                </span>
              </FieldLabel>
              <Select
                items={options}
                value={choice}
                onValueChange={(value) => setChoice(value as PurchaseDifference)}
              >
                <SelectTrigger id={differenceId} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map(({ value, label }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldDescription>{i18n.purchases.difference[`${choice}_hint`]}</FieldDescription>
            </Field>

            {choice === "account" && (
              <Field>
                <FieldLabel htmlFor={differenceAccountId}>
                  {i18n.purchases.label.difference_account}
                </FieldLabel>
                <AccountCombobox
                  id={differenceAccountId}
                  name="differenceAccountId"
                  defaultAccountId={purchase.expenseAccountId}
                  excludedAccountIds={[purchase.clearingAccountId]}
                  postableOnly
                />
              </Field>
            )}
          </>
        )}

        {!comparable && (
          <FieldDescription>{i18n.purchases.difference.exchange_hint}</FieldDescription>
        )}

        <MovementExchangeRateField
          movement={movement}
          defaultValue={comparable ? purchase.exchangeRate : undefined}
        />
      </FieldGroup>

      <div className="flex flex-wrap justify-end gap-2">
        {secondaryAction?.(pending)}

        <Button type="submit" disabled={pending}>
          {pending ? i18n.bank_movements.state.booking : i18n.bank_movements.action.book_payment}
        </Button>
      </div>
    </form>
  );
};
