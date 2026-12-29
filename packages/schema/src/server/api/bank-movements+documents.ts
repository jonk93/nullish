import * as z from "zod";
import { RecordsSchema } from "../../records";
import { ServicesSchema } from "../../services";
import { withAuditFieldsCodecs } from "./_audit";

export const BankMovementDocumentSchema = withAuditFieldsCodecs(
  RecordsSchema.Banking.MovementDocumentsSchema.SelectMovementDocumentsSchema,
);

export const GetBankMovementDocumentsResponseSchema = z.strictObject({
  data: z.array(BankMovementDocumentSchema),
});

export const AttachBankMovementDocumentRequestSchema =
  ServicesSchema.BankingSchema.AttachMovementDocumentArgsSchema;

export const BankMovementDocumentResponseSchema = z.strictObject({
  document: BankMovementDocumentSchema,
});

// The file itself, for a caller which cannot download it, e.g. through the MCP server.
export const BankMovementDocumentContentResponseSchema = BankMovementDocumentResponseSchema.extend({
  content: z.base64().describe("The file, encoded in base64"),
});

export const MOVEMENT_DOCUMENTS_MAX_MOVEMENTS = 200;

// The movements whose receipts are asked for, separated by commas.
export const GetBankMovementsDocumentsQuerySchema = z.strictObject({
  movementIds: z
    .string()
    .transform((value) => value.split(","))
    .pipe(
      z
        .array(BankMovementDocumentSchema.shape.movementId)
        .min(1)
        .max(MOVEMENT_DOCUMENTS_MAX_MOVEMENTS),
    ),
});
