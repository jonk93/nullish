import { useActionState } from "react";
import { useNavigate, useRevalidator } from "react-router";
import { RefreshCw } from "lucide-react";
import type { Api } from "@usenullish/nullish-schema/server";
import { useOrganization } from "~/context/contexts/organization.context";
import { type FormState, INIT_FORM_STATE } from "~/context/form/form";
import { buildUseSyncBankRelationAction } from "~/context/form/sync-bank-relation.form";
import { BankingPath } from "~/navigation";
import { Button } from "~/ui/components/button";
import { Input } from "~/ui/components/input";
import { useI18n } from "~/kit/i18n/i18n.context";
import { replacePlaceholders } from "~/kit/i18n/i18n.utils";
import { useNotify } from "~/kit/notifications/notify.hook";
import { useFormAction } from "~/kit/data/form.hooks";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

type SyncBankRelationResponse = Api["BankRelations"]["Client"]["SyncBankRelationResponse"];

export const SyncBankRelation = ({
  bankRelation,
  firstImport = false,
}: {
  bankRelation: Api["BankRelations"]["Client"]["BankRelation"];
  // No statement yet: the user chooses from which date the transfers are imported.
  firstImport?: boolean;
}) => {
  const { i18n } = useI18n();
  const { notifySuccess } = useNotify();
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  const organization = useOrganization();

  const syncBankRelationAction = buildUseSyncBankRelationAction({
    bankRelationId: bankRelation.id,
  });

  const syncAction = useFormAction<SyncBankRelationResponse>({
    action: async (args) => {
      const state = await syncBankRelationAction(args);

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
    <form onSubmit={buildFormSubmit({ onAction })} className="flex flex-wrap items-center gap-2">
      {firstImport && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          {i18n.bank_relations.label.sync_start_on}
          <Input
            name="startOn"
            type="date"
            className="w-auto"
            defaultValue={bankRelation.walletStartOn ?? undefined}
          />
        </label>
      )}
      <Button type="submit" disabled={pending} {...testId(testIds.bankRelations.sync)}>
        <RefreshCw />
        {pending ? i18n.bank_relations.state.syncing : i18n.bank_relations.action.sync}
      </Button>
    </form>
  );
};
