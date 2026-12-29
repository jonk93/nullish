import { useActionState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import { buildUseVoidPurchaseAction } from "~/context/form/purchase-edit.form";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/ui/components/alert-dialog";
import { useI18n } from "~/kit/i18n/i18n.context";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useFormAction } from "~/kit/data/form.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";

export const VoidPurchase = ({
  purchaseId,
  open,
  onOpenChange,
  onVoided,
}: {
  purchaseId: Api["Purchases"]["Client"]["Purchase"]["id"];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onVoided: () => void;
}) => {
  const { i18n } = useI18n();
  const { notifySuccess } = useNotify();

  const voidPurchaseAction = buildUseVoidPurchaseAction({ purchaseId });

  const voidAction = useFormAction({
    action: async (args) => {
      const state = await voidPurchaseAction(args);

      if (state.name === "ready") {
        notifySuccess({ msg: i18n.purchases.toast.void_success });
        onOpenChange(false);
        onVoided();
      }

      return state;
    },
    errorMsg: i18n.purchases.toast.void_error,
  });

  const [, onAction, pending] = useActionState<FormState, FormData>(voidAction, INIT_FORM_STATE);

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <form onSubmit={buildFormSubmit({ onAction })} className="grid gap-4">
          <AlertDialogHeader>
            <AlertDialogTitle>{i18n.purchases.text.void_title}</AlertDialogTitle>
            <AlertDialogDescription>{i18n.purchases.text.void_description}</AlertDialogDescription>
          </AlertDialogHeader>

          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>{i18n.core.action.cancel}</AlertDialogCancel>
            <AlertDialogAction type="submit" disabled={pending}>
              {pending ? i18n.purchases.state.voiding : i18n.purchases.action.void}
            </AlertDialogAction>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
};
