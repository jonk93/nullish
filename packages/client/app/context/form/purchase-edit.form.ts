import type { FormAction } from "~/context/form/form";
import type { Api } from "@usenullish/nullish-schema/server";
import { tryCatch } from "@usenullish/nullish-common";
import { PurchasesService } from "~/lib/services/purchases.services";
import { readPurchaseFormFields } from "~/context/form/_purchase.form";

type PurchaseId = Api["Purchases"]["Client"]["Purchase"]["id"];

export const buildUsePurchaseEditAction = ({
  purchaseId,
}: {
  purchaseId: PurchaseId;
}): FormAction => {
  const usePurchaseEditAction: FormAction = async ({ formData }) => {
    const values = await tryCatch(async () => readPurchaseFormFields({ formData }));

    if (values.status === "error") {
      return { name: "error" as const, err: values.err };
    }

    const result = await PurchasesService.create().update({ purchaseId, values: values.result });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return usePurchaseEditAction;
};

export const buildUseVoidPurchaseAction = ({
  purchaseId,
}: {
  purchaseId: PurchaseId;
}): FormAction => {
  const useVoidPurchaseAction: FormAction = async () => {
    const result = await PurchasesService.create().void({ purchaseId });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useVoidPurchaseAction;
};
