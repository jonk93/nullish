import type { DbStoreInitArgs } from "@usenullish/nullish-engine";
import { JournalFilesService } from "@usenullish/nullish-engine/ledger";
import { encodeWithCodecs } from "@usenullish/nullish-common";
import { ATTACHMENT_CONTENT_TYPES } from "@usenullish/nullish-schema/db";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import type { Storage } from "@usenullish/nullish-storage";
import * as z from "zod";
import { toJsonSchema } from "../types/json-response";
import { DELETE_TOOL, READ_ONLY_TOOL, WRITE_TOOL, McpTools, type McpToolsInitArgs } from "./_tools";

type JournalFilesArgs = DbStoreInitArgs & { storage: Storage };

const { JournalFileSchema } = ApiSchema.JournalFiles;

const journalEntryId = JournalFileSchema.shape.journalEntryId;

export class McpToolsJournalFiles extends McpTools<JournalFilesArgs> {
  private constructor(args: McpToolsInitArgs<JournalFilesArgs>) {
    super(args);
  }

  static create(args: McpToolsInitArgs<JournalFilesArgs>): McpToolsJournalFiles {
    return new this(args);
  }

  override registerReadOnlyTools() {
    this.#registerListJournalEntryFiles();
    this.#registerGetJournalEntryFile();
  }

  override registerWriteTools() {
    this.#registerAttachJournalEntryFile();
    this.#registerDeleteJournalEntryFile();
  }

  #service(id: z.infer<typeof journalEntryId>): JournalFilesService {
    return JournalFilesService.create({ ...this._args, journalEntryId: id });
  }

  #registerListJournalEntryFiles() {
    this.registerTool({
      title: "list_journal_entry_files",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns the files attached to a journal entry, the documents which justify it, e.g. the invoice of a supplier, a till receipt or a contract: their name, type and size, without the files themselves. Any journal entry can carry files. The files of a purchase are those of its journalEntryId, and get_purchase returns them. To find the bank movements whose booking still misses a file, use list_bank_movements with the filter documents set to without.",
      inputSchema: z.strictObject({ journalEntryId }),
      outputSchema: toJsonSchema(ApiSchema.JournalFiles.GetJournalFilesResponseSchema),
      fn: async ({ journalEntryId: id }) => {
        const result = await this.#service(id).list();

        return this.mapResult(result, (files) => ({
          data: files.map((file) => encodeWithCodecs({ schema: JournalFileSchema, value: file })),
        }));
      },
    });
  }

  #registerGetJournalEntryFile() {
    this.registerTool({
      title: "get_journal_entry_file",
      annotations: READ_ONLY_TOOL,
      description:
        "Returns a file of a journal entry with its content, encoded in base64, e.g. to read the supplier, the amount and the VAT on an invoice.",
      inputSchema: z.strictObject({
        journalEntryId,
        id: JournalFileSchema.shape.id,
      }),
      outputSchema: toJsonSchema(ApiSchema.JournalFiles.JournalFileContentResponseSchema),
      fn: async ({ journalEntryId: parentId, id }) => {
        const result = await this.#service(parentId).read({ fileId: id });
        return this.mapResult(result, ({ file, bytes }) =>
          encodeWithCodecs({
            schema: ApiSchema.JournalFiles.JournalFileContentResponseSchema,
            value: { file, content: bytes.toBase64() },
          }),
        );
      },
    });
  }

  #registerAttachJournalEntryFile() {
    this.registerTool({
      title: "attach_journal_entry_file",
      annotations: WRITE_TOOL,
      description: `Attaches a file to a journal entry, so that the booking can be justified later. The file is sent encoded in base64 and is at most 5 MB. Accepted types: ${ATTACHMENT_CONTENT_TYPES.join(", ")}. The same file cannot be attached twice to an entry. Attaching books nothing. For a supplier invoice or a receipt which is not booked yet, use create_purchase instead: it books the expense and keeps the file in one step.`,
      inputSchema: z.strictObject({
        journalEntryId,
        values: ApiSchema.JournalFiles.AttachJournalFileRequestSchema,
      }),
      outputSchema: toJsonSchema(ApiSchema.JournalFiles.JournalFileResponseSchema),
      fn: async ({ journalEntryId: id, values }) => {
        const result = await this.#service(id).attach(values);

        return this.mapResult(result, (file) => ({
          file: encodeWithCodecs({ schema: JournalFileSchema, value: file }),
        }));
      },
    });
  }

  #registerDeleteJournalEntryFile() {
    this.registerTool({
      title: "delete_journal_entry_file",
      annotations: DELETE_TOOL,
      description: "Removes a file from a journal entry and deletes it. It cannot be undone.",
      inputSchema: z.strictObject({
        journalEntryId,
        id: JournalFileSchema.shape.id,
      }),
      outputSchema: toJsonSchema(ApiSchema.JournalFiles.JournalFileResponseSchema),
      fn: async ({ journalEntryId: parentId, id }) => {
        const result = await this.#service(parentId).remove({ fileId: id });

        return this.mapResult(result, (file) => ({
          file: encodeWithCodecs({ schema: JournalFileSchema, value: file }),
        }));
      },
    });
  }
}
