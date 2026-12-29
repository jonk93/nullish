import type { FormAction } from "~/context/form/form";
import type { Api } from "@usenullish/nullish-schema/server";
import { tryCatch } from "@usenullish/nullish-common";
import { PurchasesService } from "~/lib/services/purchases.services";
import {
  readPurchaseFormFields,
  readPurchaseFormFile,
  readPurchaseMovementId,
} from "~/context/form/_purchase.form";

type Purchase = Api["Purchases"]["Client"]["Purchase"];

export interface CreatedPurchase {
  purchase: Purchase;
  settled: boolean;
}

export const buildUseNewPurchaseAction = ({
  organizationId,
}: {
  organizationId: Api["Organizations"]["Client"]["Organization"]["id"];
}): FormAction<CreatedPurchase> => {
  const useNewPurchaseAction: FormAction<CreatedPurchase> = async ({ formData }) => {
    const values = await tryCatch(async () => ({
      ...readPurchaseFormFields({ formData }),
      movementId: readPurchaseMovementId({ formData }),
      file: await readPurchaseFormFile({ formData }),
    }));

    if (values.status === "error") {
      return { name: "error" as const, err: values.err };
    }

    const created = await PurchasesService.create().submit({
      organizationId,
      purchase: values.result,
    });

    if (created.status === "error") {
      return { name: "error" as const, err: created.err };
    }

    const { purchase, remaining } = created.result.purchase;
    return { name: "ready", result: { purchase, settled: remaining === 0n } };
  };

  return useNewPurchaseAction;
};
