import * as z from "zod";
import { RecordsSchema } from "../../records";
import { ATTACHMENT_MAX_SIZE } from "../../db/constants/attachments";

const { fileName, contentType } =
  RecordsSchema.Ledger.JournalFilesSchema.SelectJournalEntryFilesSchema.shape;

// A document which justifies a booking: a PDF, or the photo or the scan of a receipt.
export const AttachJournalFileArgsSchema = z.strictObject({
  fileName,
  contentType,
  content: z
    .string()
    .min(1)
    .max(4 * Math.ceil(ATTACHMENT_MAX_SIZE / 3), "A file is at most 5 MB")
    .pipe(z.base64())
    .describe("The file, encoded in base64"),
});
