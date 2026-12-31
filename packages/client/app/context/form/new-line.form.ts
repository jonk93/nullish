import type { FormAction } from "~/context/form/form";
import type { ApiStreamArgs } from "~/lib/api/_api.browser";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import {
  createTokenSchema,
  notEmptyString,
  type Option,
  type Result,
} from "@usenullish/nullish-common";
import { LinesService } from "~/lib/services/invoices+lines.services";
import * as z from "zod";
import { readDecimalsFormField } from "~/context/form/_decimals.form";

interface SubmitInvoiceArgs extends ApiStreamArgs {
  formData: FormData;
  invoiceId: Api["Invoices"]["Client"]["Invoice"]["id"];
}

export const buildUseNewLineAction = ({
  invoiceId,
}: Pick<SubmitInvoiceArgs, "invoiceId">): FormAction => {
  const useAction: FormAction = async ({ formData, context }) => {
    const result = await submitLine({ formData, invoiceId, streamId: context?.streamId });

    if (result.status === "error") {
      return { name: "error" as const, err: result.err };
    }

    return { name: "ready" as const, result: undefined };
  };

  return useAction;
};

const FormCreateLineSchema = ApiSchema.Lines.CreateLineRequestSchema.extend({
  quantity: z.coerce.number(),
  unitPrice: z.coerce.bigint(),
});

const submitLine = async ({
  formData,
  invoiceId,
  streamId,
}: SubmitInvoiceArgs): Promise<Result<Api["InvoicesLines"]["Client"]["CreateLineResponse"]>> => {
  // TODO: kind of duplicate new-journal.form
  const tokenSchema = createTokenSchema({
    decimals: readDecimalsFormField({ formData, key: "decimals" }),
  });

  const getFormBigInt = (selector: string) => tokenSchema.parse(formData.get(selector));

  // An empty field: the line follows its invoice
  const getFormId = (selector: string): Option<string> => {
    const value = formData.get(selector);

    return typeof value === "string" && notEmptyString(value) ? value : undefined;
  };

  const line = FormCreateLineSchema.parse({
    type: formData.get("type"),
    description: formData.get("description"),
    quantity: formData.get("quantity"),
    unitPrice: getFormBigInt("unitPrice"),
    vatRateId: getFormId("vatRateId"),
    accountId: getFormId("accountId"),
    setOffPostingId: getFormId("setOffPostingId"),
  });

  return await LinesService.create().submit({ line, invoiceId, streamId });
};
