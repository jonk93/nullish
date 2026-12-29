import * as z from "zod";
import { createSelectSchema } from "drizzle-orm/zod";
import { JournalEntryFilesSchema } from "../../../db/schemas/ledger/journal-files";
import { ATTACHMENT_CONTENT_TYPES, ATTACHMENT_MAX_SIZE } from "../../../db/constants/attachments";

export const SelectJournalEntryFilesSchema = createSelectSchema(JournalEntryFilesSchema, {
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((name) => !/[\\/\p{Cc}\p{Bidi_Control}]/u.test(name) && name !== "." && name !== "..", {
      message: "A file name contains no path nor control character",
    }),
  contentType: z.enum(ATTACHMENT_CONTENT_TYPES),
  size: z.int().positive().max(ATTACHMENT_MAX_SIZE),
});
