import type { FormAction } from "~/context/form/form";
import type { Api } from "@usenullish/nullish-schema/server";
import { BankRelationsService } from "~/lib/services/bank-relations.services";

type SyncBankRelationResponse = Api["BankRelations"]["Client"]["SyncBankRelationResponse"];

export const buildUseSyncBankRelationAction = ({
  bankRelationId,
}: {
  bankRelationId: Api["BankRelations"]["Client"]["BankRelation"]["id"];
}): FormAction<SyncBankRelationResponse> => {
  const useSyncBankRelationAction: FormAction<SyncBankRelationResponse> = async ({ formData }) => {
    // Only offered, and only applied by the server, until the wallet has its first statement.
    const startOn = formData.get("startOn");
    const result = await BankRelationsService.create().sync({
      bankRelationId,
      startOn: typeof startOn === "string" && startOn !== "" ? new Date(startOn) : undefined,
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: result.result };
  };

  return useSyncBankRelationAction;
};
