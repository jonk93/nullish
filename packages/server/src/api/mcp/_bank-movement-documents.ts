import type { DbStoreInitArgs } from "@usenullish/nullish-engine";
import { MovementDocumentsService } from "@usenullish/nullish-engine/banking";
import { encodeWithCodecs } from "@usenullish/nullish-common";
import { MOVEMENT_DOCUMENT_CONTENT_TYPES } from "@usenullish/nullish-schema/db";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import type { Storage } from "@usenullish/nullish-storage";
import * as z from "zod";
import { toJsonSchema } from "../types/json-response";
import { DELETE_TOOL, READ_ONLY_TOOL, WRITE_TOOL, McpTools, type McpToolsInitArgs } from "./_tools";

type BankMovementDocumentsArgs = DbStoreInitArgs & { storage: Storage };

const { BankMovementDocumentSchema } = ApiSchema.BankMovementsDocuments;

const movementId = ApiSchema.BankMovements.BankMovementSchema.shape.id;

export class McpToolsBankMovementDocuments extends McpTools<BankMovementDocumentsArgs> {
  private constructor(args: McpToolsInitArgs<BankMovementDocumentsArgs>) {
    super(args);
  }

  static create(args: McpToolsInitArgs<BankMovementDocumentsArgs>): McpToolsBankMovementDocuments {
    return new this(args);
  }

  override registerReadOnlyTools() {
    this.#registerListBankMovementDocuments();
    this.#registerGetBankMovementDocument();
  }

  override registerWriteTools() {
    this.#registerAttachBankMovementDocument();
    this.#registerDeleteBankMovementDocument();
  }

  #service(id: z.infer<typeof movementId>): MovementDocumentsService {
    return MovementDocumentsService.create({ ...this._args, movementId: id });
  }

  #registerListBankMovementDocuments() {
    this.registerTool({
      title: "list_bank_movement_documents",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns the receipts attached to a bank movement, e.g. the invoice of the supplier or a till receipt: their name, type and size, without the files. To find the movements which still miss a receipt, use list_bank_movements with the filter documents set to without.",
      inputSchema: z.strictObject({ movementId }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementsDocuments.GetBankMovementDocumentsResponseSchema,
      ),
      fn: async ({ movementId: id }) => {
        const result = await this.#service(id).list();

        return this.mapResult(result, (documents) => ({
          data: documents.map((document) =>
            encodeWithCodecs({ schema: BankMovementDocumentSchema, value: document }),
          ),
        }));
      },
    });
  }

  #registerGetBankMovementDocument() {
    this.registerTool({
      title: "get_bank_movement_document",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns a receipt of a bank movement with its file, encoded in base64, e.g. to read the supplier, the amount and the VAT on it before booking the movement.",
      inputSchema: z.strictObject({
        movementId,
        id: BankMovementDocumentSchema.shape.id,
      }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementsDocuments.BankMovementDocumentContentResponseSchema,
      ),
      fn: async ({ movementId: parentId, id }) => {
        const result = await this.#service(parentId).read({ documentId: id });
        return this.mapResult(result, ({ document, bytes }) =>
          encodeWithCodecs({
            schema: ApiSchema.BankMovementsDocuments.BankMovementDocumentContentResponseSchema,
            value: { document, content: bytes.toBase64() },
          }),
        );
      },
    });
  }

  #registerAttachBankMovementDocument() {
    this.registerTool({
      title: "attach_bank_movement_document",
      annotations: WRITE_TOOL,
      description: `Attaches a receipt to a bank movement, so that the expense can be justified later. The file is sent encoded in base64 and is at most 5 MB. Accepted types: ${MOVEMENT_DOCUMENT_CONTENT_TYPES.join(", ")}. The same file cannot be attached twice to a movement. A receipt can be attached before or after the movement is reconciled. Attaching books nothing: book the expense with reconcile_bank_movement.`,
      inputSchema: z.strictObject({
        movementId,
        values: ApiSchema.BankMovementsDocuments.AttachBankMovementDocumentRequestSchema,
      }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema,
      ),
      fn: async ({ movementId: id, values }) => {
        const result = await this.#service(id).attach(values);

        return this.mapResult(result, (document) => ({
          document: encodeWithCodecs({ schema: BankMovementDocumentSchema, value: document }),
        }));
      },
    });
  }

  #registerDeleteBankMovementDocument() {
    this.registerTool({
      title: "delete_bank_movement_document",
      annotations: DELETE_TOOL,
      description:
        "Removes a receipt from a bank movement and deletes its file. It cannot be undone.",
      inputSchema: z.strictObject({
        movementId,
        id: BankMovementDocumentSchema.shape.id,
      }),
      outputSchema: toJsonSchema(
        ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema,
      ),
      fn: async ({ movementId: parentId, id }) => {
        const result = await this.#service(parentId).remove({ documentId: id });

        return this.mapResult(result, (document) => ({
          document: encodeWithCodecs({ schema: BankMovementDocumentSchema, value: document }),
        }));
      },
    });
  }
}
