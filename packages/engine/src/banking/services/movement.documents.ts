import { posix } from "node:path";
import type { DbUserContextArgs } from "@usenullish/nullish-db";
import { type Result, tryCatch } from "@usenullish/nullish-common";
import { CryptoHasher as BunCryptoHasher } from "bun";
import {
  MOVEMENT_DOCUMENT_EXTENSIONS,
  MOVEMENT_DOCUMENT_MAX_SIZE,
  MOVEMENT_DOCUMENTS_STORAGE_PATH,
  type MovementDocumentContentType,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import type { Storage } from "@usenullish/nullish-storage";
import { EngineError } from "../../errors";
import { ServiceContext } from "../../_service/service";
import {
  deleteMovementDocument,
  getMovementDocument,
  insertMovementDocument,
  listMovementDocuments,
  movementOrganizationId,
} from "../_helpers/movement-documents";

export {
  MovementDocumentDuplicateError,
  MovementDocumentNotFoundError,
} from "../_helpers/movement-documents";

type MovementDocument = Records["Banking"]["MovementDocuments"]["Select"];
type AttachMovementDocumentArgs = Services["Banking"]["AttachMovementDocument"]["Args"];
type DocumentId = { documentId: MovementDocument["id"] };

export type MovementDocumentsServiceArgs = DbUserContextArgs & {
  movementId: MovementDocument["movementId"];
  storage: Storage;
};

export class MovementDocumentTooLargeError extends EngineError {}
export class MovementDocumentContentError extends EngineError {}

const matchesContentType: Record<MovementDocumentContentType, (header: string) => boolean> = {
  "application/pdf": (header) => header.startsWith("%PDF-"),
  "image/jpeg": (header) => header.startsWith("\xff\xd8\xff"),
  "image/png": (header) => header.startsWith("\x89PNG\r\n\x1a\n"),
  "image/webp": (header) => header.startsWith("RIFF") && header.slice(8) === "WEBP",
  // The ftyp box alone is shared by other formats, including MP4.
  "image/heic": (header) => /^ftyp(?:heic|heix|hevc|hevx)$/.test(header.slice(4)),
};

const sha256 = (bytes: Uint8Array) => new BunCryptoHasher("sha256").update(bytes).digest("hex");

// Decodes a file sent in base64 and checks its size and that it is what it says it is.
export const readVerifiedFile = ({
  contentType,
  content,
}: Pick<AttachMovementDocumentArgs, "contentType" | "content">): {
  bytes: Uint8Array;
  size: number;
  sha256: string;
} => {
  const bytes = Uint8Array.fromBase64(content);

  if (bytes.length > MOVEMENT_DOCUMENT_MAX_SIZE) {
    throw new MovementDocumentTooLargeError(
      `A receipt is at most ${MOVEMENT_DOCUMENT_MAX_SIZE / 1024 / 1024} MB`,
    );
  }

  if (!matchesContentType[contentType](String.fromCharCode(...bytes.subarray(0, 12)))) {
    throw new MovementDocumentContentError(`The file does not match ${contentType}`);
  }

  return { bytes, size: bytes.length, sha256: sha256(bytes) };
};

export const movementDocumentStorageKey = ({
  organizationId,
  movementId,
  id,
  contentType,
}: Pick<MovementDocument, "organizationId" | "movementId" | "id" | "contentType">): string =>
  posix.join(
    MOVEMENT_DOCUMENTS_STORAGE_PATH,
    organizationId,
    movementId,
    `${id}.${MOVEMENT_DOCUMENT_EXTENSIONS[contentType]}`,
  );

export class MovementDocumentsService extends ServiceContext {
  readonly #movementId: MovementDocument["movementId"];
  readonly #storage: Storage;

  private constructor({ movementId, storage, ...rest }: MovementDocumentsServiceArgs) {
    super(rest);
    this.#movementId = movementId;
    this.#storage = storage;
  }

  static create(args: MovementDocumentsServiceArgs): MovementDocumentsService {
    return new this(args);
  }

  attach(args: AttachMovementDocumentArgs): Promise<Result<MovementDocument>> {
    return tryCatch(async () => {
      const { fileName, contentType, content } =
        ServicesSchema.BankingSchema.AttachMovementDocumentArgsSchema.parse(args);

      const bytes = Uint8Array.fromBase64(content);
      if (bytes.length > MOVEMENT_DOCUMENT_MAX_SIZE) {
        throw new MovementDocumentTooLargeError(
          `A receipt is at most ${MOVEMENT_DOCUMENT_MAX_SIZE / 1024 / 1024} MB`,
        );
      }

      if (!matchesContentType[contentType](String.fromCharCode(...bytes.subarray(0, 12)))) {
        throw new MovementDocumentContentError(`The file does not match ${contentType}`);
      }

      const movementId = this.#movementId;
      const metadata = {
        movementId,
        fileName,
        contentType,
        size: bytes.length,
        sha256: sha256(bytes),
      };
      return this._withAuth(async (tx) => {
        const organizationId = await movementOrganizationId({ tx, movementId, forWrite: true });
        const document = await insertMovementDocument({
          tx,
          values: { organizationId, ...metadata },
        });
        const key = movementDocumentStorageKey(document);
        try {
          await this.#storage.put({ key, body: new Blob([bytes], { type: contentType }) });
        } catch (err) {
          // A failed write may have left a partial file. This key belongs only to this insert.
          await this.#storage.remove({ key }).catch((cleanupError) => {
            console.error("Failed to clean up an incomplete receipt", cleanupError);
          });
          throw err;
        }
        return document;
      });
    });
  }

  list(): Promise<Result<MovementDocument[]>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        await movementOrganizationId({ tx, movementId: this.#movementId });
        return listMovementDocuments({ tx, movementIds: [this.#movementId] });
      }),
    );
  }

  read({
    documentId,
  }: DocumentId): Promise<Result<{ document: MovementDocument; bytes: Uint8Array<ArrayBuffer> }>> {
    return tryCatch(async () => {
      const document = await this._withAuth((tx) =>
        getMovementDocument({ tx, movementId: this.#movementId, id: documentId }),
      );
      const { stream } = await this.#storage.get({ key: movementDocumentStorageKey(document) });

      // Verify the bounded file before sending a successful response, including for late stream errors.
      const bytes = new Uint8Array(document.size);
      let offset = 0;
      for await (const chunk of stream) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== document.size || sha256(bytes) !== document.sha256) {
        throw new Error("Stored receipt does not match its metadata");
      }
      return { document, bytes };
    });
  }

  remove({ documentId }: DocumentId): Promise<Result<MovementDocument>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        const document = await deleteMovementDocument({
          tx,
          movementId: this.#movementId,
          id: documentId,
        });
        // Roll back the row if storage fails, so the caller can retry the same idempotent removal.
        await this.#storage.remove({ key: movementDocumentStorageKey(document) });
        return document;
      }),
    );
  }
}

export class ListMovementDocumentsService extends ServiceContext {
  private constructor(args: DbUserContextArgs) {
    super(args);
  }

  static create(args: DbUserContextArgs): ListMovementDocumentsService {
    return new this(args);
  }

  list({
    movementIds,
  }: {
    movementIds: MovementDocument["movementId"][];
  }): Promise<Result<MovementDocument[]>> {
    return tryCatch(() => this._withAuth((tx) => listMovementDocuments({ tx, movementIds })));
  }
}
