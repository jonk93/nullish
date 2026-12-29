import type { FormAction } from "~/context/form/form";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { readTextFormField } from "~/context/form/_contact-details.form";
import { emptyStringToNull, isNullish, type Option } from "@usenullish/nullish-common";
import * as z from "zod";
import { BankMovementsService } from "~/lib/services/bank-movements.services";
import { PurchasesService } from "~/lib/services/purchases.services";

type BankMovementId = Api["BankMovements"]["Client"]["BankMovement"]["id"];
type InvoiceId = Api["Invoices"]["Client"]["Invoice"]["id"];
type PayslipId = Api["PayslipSummaries"]["Client"]["PayslipSummary"]["payslip"]["id"];

// Only asked for a movement in another currency than the base currency.
const readExchangeRate = ({ formData }: { formData: FormData }): Option<number> => {
  const exchangeRate = readTextFormField({ formData, key: "exchangeRate" });
  return isNullish(exchangeRate) ? undefined : Number(exchangeRate);
};

export const buildUseReconcileMovementWithInvoiceAction = ({
  bankMovementId,
  invoiceId,
}: {
  bankMovementId: BankMovementId;
  invoiceId: InvoiceId;
}): FormAction => {
  const useReconcileMovementWithInvoiceAction: FormAction = async ({ formData }) => {
    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation: {
        type: "invoice",
        invoiceId,
        exchangeRate: readExchangeRate({ formData }),
      },
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useReconcileMovementWithInvoiceAction;
};

export const buildUseReconcileMovementWithPayslipAction = ({
  bankMovementId,
  payslipId,
}: {
  bankMovementId: BankMovementId;
  payslipId: PayslipId;
}): FormAction => {
  const useReconcileMovementWithPayslipAction: FormAction = async () => {
    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation: { type: "payslip", payslipId },
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useReconcileMovementWithPayslipAction;
};

type PurchaseId = Api["Purchases"]["Client"]["Purchase"]["id"];

// What to do when the movement pays more or less than the purchase, in the same currency.
export const PURCHASE_DIFFERENCES = ["correct", "account", "part"] as const;
export type PurchaseDifference = (typeof PURCHASE_DIFFERENCES)[number];

// The movement pays one purchase. `paid` is what the movement pays, `remaining` what the purchase
// still asks for: when they differ in the same currency, the form says what the difference is.
export const buildUseReconcileMovementWithPurchaseAction = ({
  bankMovementId,
  purchaseId,
  paid,
  settled,
  comparable,
}: {
  bankMovementId: BankMovementId;
  purchaseId: PurchaseId;
  paid: bigint;
  // What other movements have already paid of the purchase.
  settled: bigint;
  // Whether the movement and the purchase are in the same currency.
  comparable: boolean;
}): FormAction => {
  const useReconcileMovementWithPurchaseAction: FormAction = async ({ formData }) => {
    const difference = z
      .enum(PURCHASE_DIFFERENCES)
      .optional()
      .parse(readTextFormField({ formData, key: "difference" }) ?? undefined);

    // The tip is part of the expense: the purchase is raised or lowered to what was paid.
    if (comparable && difference === "correct") {
      const corrected = await PurchasesService.create().update({
        purchaseId,
        values: { amount: settled + paid },
      });

      if (corrected.status === "error") {
        return { name: "error" as const, err: corrected.err };
      }
    }

    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation: {
        type: "purchases",
        purchases: [{ purchaseId, amount: comparable && difference === "part" ? paid : undefined }],
        exchangeRate: readExchangeRate({ formData }),
        differenceAccountId:
          difference === "account"
            ? (readTextFormField({ formData, key: "differenceAccountId" }) ?? undefined)
            : undefined,
      },
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useReconcileMovementWithPurchaseAction;
};

const FormReconcileMovementWithAccountSchema =
  ApiSchema.BankMovementsReconcile.ReconcileBankMovementWithAccountRequestSchema.extend({
    description: emptyStringToNull(z.string().nullable()),
    vatRateId: emptyStringToNull(
      ApiSchema.BankMovementsReconcile.ReconcileBankMovementWithAccountRequestSchema.shape
        .vatRateId,
    ),
  });

export const buildUseReconcileMovementWithAccountAction = ({
  bankMovementId,
}: {
  bankMovementId: BankMovementId;
}): FormAction => {
  const useReconcileMovementWithAccountAction: FormAction = async ({ formData }) => {
    const reconciliation = FormReconcileMovementWithAccountSchema.parse({
      type: "account",
      accountId: formData.get("accountId"),
      description: formData.get("description"),
      vatRateId: formData.get("vatRateId"),
      exchangeRate: readExchangeRate({ formData }),
    });

    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation,
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useReconcileMovementWithAccountAction;
};

export const buildUseIgnoreMovementAction = ({
  bankMovementId,
}: {
  bankMovementId: BankMovementId;
}): FormAction => {
  const useIgnoreMovementAction: FormAction = async () => {
    const result = await BankMovementsService.create().ignore({ bankMovementId });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useIgnoreMovementAction;
};
