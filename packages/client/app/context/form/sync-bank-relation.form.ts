import type { UseActionStateFn } from "~/context/form/form";
import type { Api } from "@usenullish/nullish-schema/server";
import { BankRelationsService } from "~/lib/services/bank-relations.services";

type SyncBankRelationResponse = Api["BankRelations"]["Client"]["SyncBankRelationResponse"];

export const buildUseSyncBankRelationAction = ({
  bankRelationId,
}: {
  bankRelationId: Api["BankRelations"]["Client"]["BankRelation"]["id"];
}): UseActionStateFn<SyncBankRelationResponse> => {
  const useSyncBankRelationAction: UseActionStateFn<SyncBankRelationResponse> = async () => {
    const result = await BankRelationsService.create().sync({ bankRelationId });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: result.result };
  };

  return useSyncBankRelationAction;
};
