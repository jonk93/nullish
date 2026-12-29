import { useActionState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { Navigate } from "react-router";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import { PurchaseFileNotAcceptedError } from "~/context/form/_purchase.form";
import { buildUseNewPurchaseAction, type CreatedPurchase } from "~/context/form/new-purchase.form";
import { type PurchaseDefaults, PurchaseFields } from "~/components/purchases/form/purchase-fields";
import { Button } from "~/ui/components/button";
import { Field, FieldGroup } from "~/ui/components/field";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useFormAction } from "~/kit/data/form.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { BillingPath } from "~/navigation";

export const NewPurchase = ({
  organizationId,
  defaults,
  vatRates,
  vatMethods,
  periods,
}: {
  organizationId: Api["Organizations"]["Client"]["Organization"]["id"];
  defaults: PurchaseDefaults;
  vatRates: Api["VatRates"]["Client"]["VatRate"][];
  vatMethods: Api["VatMethods"]["Client"]["VatMethod"][];
  periods: Api["Periods"]["Client"]["Period"][];
}) => {
  const { i18n } = useI18n();
  const { notifySuccess, notifyError } = useNotify();

  const createAction = buildUseNewPurchaseAction({ organizationId });

  const createWithToastAction = useFormAction<CreatedPurchase>({
    action: async (args) => {
      const state = await createAction(args);

      if (state.name === "error" && state.err instanceof PurchaseFileNotAcceptedError) {
        notifyError({ msg: i18n.files.toast.not_accepted });
        return INIT_FORM_STATE;
      }

      if (state.name === "ready") {
        notifySuccess({
          msg:
            state.result.settled === "done"
              ? i18n.purchases.toast.create_settled_success
              : i18n.purchases.toast.create_success,
        });

        if (state.result.settled === "failed") {
          notifyError({ msg: i18n.purchases.toast.settle_later });
        }
      }

      return state;
    },
    errorMsg: i18n.purchases.toast.create_error,
  });

  const [state, onAction, pending] = useActionState<FormState<CreatedPurchase>, FormData>(
    createWithToastAction,
    INIT_FORM_STATE,
  );

  if (state.name === "ready") {
    return (
      <Navigate
        to={BillingPath.create({ organizationId }).to({
          path: `/purchases/${state.result.purchase.id}`,
        })}
      />
    );
  }

  return (
    <form onSubmit={buildFormSubmit({ onAction })} className="mx-auto w-full max-w-2xl py-10">
      <FieldGroup>
        <h1 className="text-xs font-medium">{i18n.purchases.text.create_title}</h1>

        <PurchaseFields
          defaults={defaults}
          vatRates={vatRates}
          vatMethods={vatMethods}
          periods={periods}
        />

        <Field>
          <Button type="submit" disabled={pending}>
            {pending ? i18n.purchases.state.creating : i18n.purchases.action.save}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  );
};
