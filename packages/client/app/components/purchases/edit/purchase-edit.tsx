import { useActionState, useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { useRevalidator } from "react-router";
import { useNavigateBack } from "~/kit/router/navigate-back.hooks";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import { buildUsePurchaseEditAction } from "~/context/form/purchase-edit.form";
import { PurchaseFields } from "~/components/purchases/form/purchase-fields";
import { Button } from "~/ui/components/button";
import { Field, FieldDescription, FieldGroup } from "~/ui/components/field";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useFormAction } from "~/kit/data/form.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { BillingPath } from "~/navigation";

export const PurchaseEdit = ({
  organizationId,
  summary,
  vatRates,
  vatMethods,
  periods,
}: {
  organizationId: Api["Organizations"]["Client"]["Organization"]["id"];
  summary: Api["Purchases"]["Client"]["PurchaseSummary"];
  vatRates: Api["VatRates"]["Client"]["VatRate"][];
  vatMethods: Api["VatMethods"]["Client"]["VatMethod"][];
  periods: Api["Periods"]["Client"]["Period"][];
}) => {
  const { i18n } = useI18n();
  const { notifySuccess } = useNotify();
  const navigateBack = useNavigateBack();
  const { revalidate } = useRevalidator();

  // Keep the version the user actually edited if the route revalidates in the background.
  const [{ purchase, settled }] = useState(summary);
  const editAction = buildUsePurchaseEditAction({
    purchaseId: purchase.id,
    version: purchase.version,
  });

  const editWithToastAction = useFormAction({
    action: async (args) => {
      const state = await editAction(args);

      if (state.name === "ready") {
        await revalidate();
        notifySuccess({ msg: i18n.purchases.toast.update_success });

        await navigateBack({
          fallback: BillingPath.create({ organizationId }).to({
            path: `/purchases/${purchase.id}`,
          }),
        });
      }

      return state;
    },
    errorMsg: i18n.purchases.toast.update_error,
  });

  const [, onAction, pending] = useActionState<FormState, FormData>(
    editWithToastAction,
    INIT_FORM_STATE,
  );

  return (
    <form onSubmit={buildFormSubmit({ onAction })} className="mx-auto w-full max-w-2xl py-10">
      <FieldGroup>
        <h1 className="text-xs font-medium">{i18n.purchases.text.edit_title}</h1>

        <FieldDescription>
          {settled > 0n ? i18n.purchases.text.edit_settled_hint : i18n.purchases.text.edit_hint}
        </FieldDescription>

        <PurchaseFields
          purchase={purchase}
          settled={settled > 0n}
          vatRates={vatRates}
          vatMethods={vatMethods}
          periods={periods}
        />

        <Field>
          <Button type="submit" disabled={pending}>
            {pending ? i18n.purchases.state.saving : i18n.purchases.action.save}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  );
};
