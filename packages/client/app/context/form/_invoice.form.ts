import { FormDateSchema } from "~/context/form/_date.form";
import { emptyStringToNull } from "@usenullish/nullish-common";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import * as z from "zod";

export const InvoiceFormFieldsSchema = z.strictObject({
  issueOn: FormDateSchema,
  dueOn: emptyStringToNull(FormDateSchema.nullable()),
  exchangeRate: z.coerce.number(),
  vatRateId: emptyStringToNull(z.uuid().nullable()),
  incomeAccountId: emptyStringToNull(ApiSchema.Invoices.InvoiceSchema.shape.incomeAccountId),
});

export const readInvoiceFormFields = ({ formData }: { formData: FormData }) => ({
  clientId: formData.get("clientId"),
  issueOn: formData.get("issueOn"),
  dueOn: formData.get("dueOn"),
  exchangeRate: formData.get("exchangeRate"),
  currency: formData.get("currency"),
  vatRateId: formData.get("vatRateId"),
  incomeAccountId: formData.get("incomeAccountId"),
});
