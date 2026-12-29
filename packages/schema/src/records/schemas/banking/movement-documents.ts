import * as z from "zod";
import { createInsertSchema, createSelectSchema } from "drizzle-orm/zod";
import { MovementDocumentsSchema } from "../../../db/schemas/banking/movement-documents";
import {
  MOVEMENT_DOCUMENT_CONTENT_TYPES,
  MOVEMENT_DOCUMENT_MAX_SIZE,
} from "../../../db/constants/movement-documents";
import { INSERT_OMIT_FIELDS } from "../../../primitives";

const refineMovementDocuments = {
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((name) => !/[\\/\p{Cc}\p{Bidi_Control}]/u.test(name) && name !== "." && name !== "..", {
      message: "A file name contains no path nor control character",
    }),
  contentType: z.enum(MOVEMENT_DOCUMENT_CONTENT_TYPES),
  size: z.int().positive().max(MOVEMENT_DOCUMENT_MAX_SIZE),
};

export const SelectMovementDocumentsSchema = createSelectSchema(
  MovementDocumentsSchema,
  refineMovementDocuments,
);
export const InsertMovementDocumentsSchema = createInsertSchema(
  MovementDocumentsSchema,
  refineMovementDocuments,
).omit(INSERT_OMIT_FIELDS);
