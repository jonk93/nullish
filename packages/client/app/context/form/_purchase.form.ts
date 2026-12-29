import { createTokenSchema, emptyStringToNull, type Option } from "@usenullish/nullish-common";
import { readJournalFile } from "~/context/form/_journal-file.form";
import type { Api } from "@usenullish/nullish-schema/server";
import { PurchaseKind } from "@usenullish/nullish-schema/db";
import * as z from "zod";
import { readTextFormField } from "~/context/form/_contact-details.form";
import { readDecimalsFormField } from "~/context/form/_decimals.form";

type AttachBody = Api["JournalFiles"]["Client"]["AttachJournalFileBody"];

const documentDate = z.iso.date().pipe(z.coerce.date());

const PurchaseFormFieldsSchema = z.strictObject({
  supplier: z.string(),
  description: z.string().nullable(),
  issuedOn: documentDate,
  dueOn: emptyStringToNull(documentDate.nullable()),
  paid: z.boolean(),
  amount: z.bigint(),
  currency: z.string(),
  exchangeRate: z.coerce.number(),
  expenseAccountId: z.string(),
  vatRateId: emptyStringToNull(z.uuid().nullable()),
  paymentReference: z.string().nullable(),
});

// What the form of a purchase holds, whether it enters or corrects one.
export const readPurchaseFormFields = ({ formData }: { formData: FormData }) => {
  const kind = z.enum(PurchaseKind).parse(formData.get("kind"));

  const amount = createTokenSchema({
    decimals: readDecimalsFormField({ formData, key: "decimals" }),
  }).parse(formData.get("amount"));

  return PurchaseFormFieldsSchema.parse({
    supplier: formData.get("supplier"),
    description: readTextFormField({ formData, key: "description" }),
    issuedOn: formData.get("issuedOn"),
    // An expense already paid is not due.
    dueOn: kind === PurchaseKind.INVOICE ? formData.get("dueOn") : null,
    paid: kind === PurchaseKind.PAID_EXPENSE,
    amount,
    currency: formData.get("currency"),
    exchangeRate: formData.get("exchangeRate"),
    expenseAccountId: formData.get("expenseAccountId"),
    vatRateId: formData.get("vatRateId"),
    paymentReference: readTextFormField({ formData, key: "paymentReference" }),
  });
};

// The file of the form, read and encoded, if one was chosen.
export const readPurchaseFormFile = async ({
  formData,
}: {
  formData: FormData;
}): Promise<Option<AttachBody>> => {
  const file = formData.get("file");

  return file instanceof File && file.name !== "" ? readJournalFile(file) : undefined;
};

// The movement the purchase was entered from, which pays it.
export const readPurchaseMovementId = ({ formData }: { formData: FormData }): Option<string> => {
  return readTextFormField({ formData, key: "movementId" }) ?? undefined;
};
