import type { FormAction } from "~/context/form/form";
import type { Api } from "@usenullish/nullish-schema/server";
import { isNullish, tryCatch } from "@usenullish/nullish-common";
import { PurchasesService } from "~/lib/services/purchases.services";
import { BankMovementsService } from "~/lib/services/bank-movements.services";
import {
  readPurchaseFormFields,
  readPurchaseFormFile,
  readPurchaseMovementId,
} from "~/context/form/_purchase.form";

type Purchase = Api["Purchases"]["Client"]["Purchase"];

export interface CreatedPurchase {
  purchase: Purchase;
  // Entered from a movement: whether that movement could be booked as its payment right away.
  settled: "done" | "failed" | "none";
}

export const buildUseNewPurchaseAction = ({
  organizationId,
}: {
  organizationId: Api["Organizations"]["Client"]["Organization"]["id"];
}): FormAction<CreatedPurchase> => {
  const useNewPurchaseAction: FormAction<CreatedPurchase> = async ({ formData }) => {
    const values = await tryCatch(async () => ({
      ...readPurchaseFormFields({ formData }),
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

    const {
      purchase: { purchase },
    } = created.result;

    const movementId = readPurchaseMovementId({ formData });

    if (isNullish(movementId)) {
      return { name: "ready" as const, result: { purchase, settled: "none" } };
    }

    // The purchase is in the books either way. If its amount is not the one of the movement, the
    // payment is settled from the purchase, where the difference is decided.
    const reconciled = await BankMovementsService.create().reconcile({
      bankMovementId: movementId,
      reconciliation: { type: "purchases", purchases: [{ purchaseId: purchase.id }] },
    });

    return {
      name: "ready" as const,
      result: { purchase, settled: reconciled.status === "error" ? "failed" : "done" },
    };
  };

  return useNewPurchaseAction;
};
