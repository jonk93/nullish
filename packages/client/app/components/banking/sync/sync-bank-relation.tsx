import { useActionState } from "react";
import { useNavigate, useRevalidator } from "react-router";
import { RefreshCw } from "lucide-react";
import type { Api } from "@usenullish/nullish-schema/server";
import { useOrganization } from "~/context/contexts/organization.context";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import { buildUseSyncBankRelationAction } from "~/context/form/sync-bank-relation.form";
import { BankingPath } from "~/navigation";
import { Button } from "~/ui/components/button";
import { useI18n } from "~/kit/i18n/i18n.context";
import { replacePlaceholders } from "~/kit/i18n/i18n.utils";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useActionWithNotifyError } from "~/kit/data/form.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

type SyncBankRelationResponse = Api["BankRelations"]["Client"]["SyncBankRelationResponse"];

export const SyncBankRelation = ({
  bankRelation,
}: {
  bankRelation: Api["BankRelations"]["Client"]["BankRelation"];
}) => {
  const { i18n } = useI18n();
  const { notifySuccess } = useNotify();
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  const organization = useOrganization();

  const syncBankRelationAction = buildUseSyncBankRelationAction({
    bankRelationId: bankRelation.id,
  });

  const syncAction = useActionWithNotifyError<SyncBankRelationResponse>({
    action: async (prevState, formData) => {
      const state = await syncBankRelationAction(prevState, formData);

      if (state.name === "ready") {
        const {
          movements: { inserted, reconciled },
        } = state.result;

        notifySuccess({
          msg:
            inserted === 0 && reconciled === 0
              ? i18n.bank_relations.toast.sync_nothing_new
              : replacePlaceholders(i18n.bank_relations.toast.sync_success, {
                  "{inserted}": `${inserted}`,
                  "{reconciled}": `${reconciled}`,
                }),
        });

        if (inserted > reconciled) {
          await navigate(
            BankingPath.create({ organizationId: organization.id }).to({
              path: `/${bankRelation.id}/reconcile`,
            }),
          );
        } else {
          await revalidate();
        }
      }

      return state;
    },
    errorMsg: i18n.bank_relations.toast.sync_error,
  });

  const [, onAction, pending] = useActionState<FormState<SyncBankRelationResponse>, FormData>(
    syncAction,
    INIT_FORM_STATE,
  );

  return (
    <form onSubmit={buildFormSubmit({ onAction })}>
      <Button type="submit" disabled={pending} {...testId(testIds.bankRelations.sync)}>
        <RefreshCw />
        {pending ? i18n.bank_relations.state.syncing : i18n.bank_relations.action.sync}
      </Button>
    </form>
  );
};
