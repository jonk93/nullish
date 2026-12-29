import type { FormAction } from "~/context/form/form";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import { readTextFormField } from "~/context/form/_contact-details.form";
import { emptyStringToNull, isNullish, type Option } from "@usenullish/nullish-common";
import * as z from "zod";
import { BankMovementsService } from "~/lib/services/bank-movements.services";
import type { PurchasePayment } from "~/context/form/_purchase-payment";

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
  const useReconcileMovementWithInvoiceAction: FormAction = async ({ formData, context }) => {
    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation: {
        type: "invoice",
        invoiceId,
        exchangeRate: readExchangeRate({ formData }),
      },
      streamId: context?.streamId,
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
  const useReconcileMovementWithPayslipAction: FormAction = async ({ context }) => {
    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation: { type: "payslip", payslipId },
      streamId: context?.streamId,
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useReconcileMovementWithPayslipAction;
};

export const buildUseReconcileMovementWithPurchaseAction =
  ({
    bankMovementId,
    payment,
  }: {
    bankMovementId: BankMovementId;
    payment: PurchasePayment;
  }): FormAction =>
  async ({ formData, context }) => {
    const differenceAccountId = payment?.difference
      ? (readTextFormField({ formData, key: "differenceAccountId" }) ?? undefined)
      : undefined;
    if (isNullish(payment) || (payment.difference !== 0n && !differenceAccountId))
      return { name: "error", err: new Error("Incomplete purchase allocation") };

    const result = await BankMovementsService.create().reconcile({
      bankMovementId,
      reconciliation: {
        type: "purchases",
        purchases: payment.purchases,
        exchangeRate: payment.exchangeRate,
        differenceAccountId,
      },
      streamId: context?.streamId,
    });

    if (result.status === "error") return { name: "error", err: result.err };
    return { name: "ready", result: undefined };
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
  const useReconcileMovementWithAccountAction: FormAction = async ({ formData, context }) => {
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
      streamId: context?.streamId,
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
  const useIgnoreMovementAction: FormAction = async ({ context }) => {
    const result = await BankMovementsService.create().ignore({
      bankMovementId,
      streamId: context?.streamId,
    });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useIgnoreMovementAction;
};
