import * as z from "zod";
import { RecordsSchema } from "../../records";
import { ServicesSchema } from "../../services";
import { withAuditFieldsCodecs } from "./_audit";

export const JournalFileSchema = withAuditFieldsCodecs(
  RecordsSchema.Ledger.JournalFilesSchema.SelectJournalEntryFilesSchema,
);

export const GetJournalFilesResponseSchema = z.strictObject({
  data: z.array(JournalFileSchema),
});

export const AttachJournalFileRequestSchema =
  ServicesSchema.JournalFilesSchema.AttachJournalFileArgsSchema;

export const JournalFileResponseSchema = z.strictObject({
  file: JournalFileSchema,
});

// The file itself, for a caller which cannot download it, e.g. through the MCP server.
export const JournalFileContentResponseSchema = JournalFileResponseSchema.extend({
  content: z.base64().describe("The file, encoded in base64"),
});

export const JOURNAL_FILES_MAX_ENTRIES = 200;

// The journal entries whose files are asked for, separated by commas.
export const GetJournalEntriesFilesQuerySchema = z.strictObject({
  journalEntryIds: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(JournalFileSchema.shape.journalEntryId).min(1).max(JOURNAL_FILES_MAX_ENTRIES)),
});
