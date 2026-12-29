import {
  createTokenSchema,
  emptyStringToNull,
  isNullish,
  type Option,
} from "@usenullish/nullish-common";
import { ATTACHMENT_MAX_SIZE } from "@usenullish/nullish-schema/db";
import { type Api, ApiSchema } from "@usenullish/nullish-schema/server";
import * as z from "zod";
import { readTextFormField } from "~/context/form/_contact-details.form";
import { readDecimalsFormField } from "~/context/form/_decimals.form";

type AttachBody = Api["JournalFiles"]["Client"]["AttachJournalFileBody"];

export class PurchaseFileNotAcceptedError extends Error {}

const PurchaseFormFieldsSchema = z.strictObject({
  supplier: z.string(),
  description: z.string().nullable(),
  issuedOn: z.coerce.date(),
  dueOn: emptyStringToNull(z.coerce.date().nullable()),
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
  const paid = formData.get("kind") === "paid";

  const amount = createTokenSchema({
    decimals: readDecimalsFormField({ formData, key: "decimals" }),
  }).parse(formData.get("amount"));

  return PurchaseFormFieldsSchema.parse({
    supplier: formData.get("supplier"),
    description: readTextFormField({ formData, key: "description" }),
    issuedOn: formData.get("issuedOn"),
    // An expense already paid is not due.
    dueOn: paid ? null : formData.get("dueOn"),
    paid,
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

  if (!(file instanceof File) || file.size === 0) {
    return undefined;
  }

  const contentType =
    ApiSchema.JournalFiles.AttachJournalFileRequestSchema.shape.contentType.safeParse(file.type);

  if (!contentType.success || file.size > ATTACHMENT_MAX_SIZE) {
    throw new PurchaseFileNotAcceptedError();
  }

  return {
    fileName: file.name,
    contentType: contentType.data,
    content: new Uint8Array(await file.arrayBuffer()).toBase64(),
  };
};

// The movement the purchase was entered from, which pays it.
export const readPurchaseMovementId = ({ formData }: { formData: FormData }): Option<string> => {
  const movementId = readTextFormField({ formData, key: "movementId" });
  return isNullish(movementId) ? undefined : movementId;
};
