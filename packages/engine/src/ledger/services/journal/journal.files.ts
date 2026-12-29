import { posix } from "node:path";
import type { DbUserContextArgs, Tx } from "@usenullish/nullish-db";
import { type Result, tryCatch } from "@usenullish/nullish-common";
import { CryptoHasher as BunCryptoHasher } from "bun";
import {
  ATTACHMENT_EXTENSIONS,
  ATTACHMENT_MAX_SIZE,
  ATTACHMENTS_STORAGE_PATH,
  type AttachmentContentType,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import type { Storage } from "@usenullish/nullish-storage";
import { EngineError } from "../../../errors";
import { ServiceContext } from "../../../_service/service";
import {
  deleteJournalFile,
  getJournalFile,
  insertJournalFile,
  journalEntryOrganizationId,
  listJournalFiles,
} from "../../_helpers/journal-files";

export { JournalFileDuplicateError, JournalFileNotFoundError } from "../../_helpers/journal-files";

type JournalFile = Records["Ledger"]["JournalFiles"]["Select"];
type AttachJournalFileArgs = Services["JournalFiles"]["Attach"]["Args"];
type FileId = { fileId: JournalFile["id"] };

export type JournalFilesServiceArgs = DbUserContextArgs & {
  journalEntryId: JournalFile["journalEntryId"];
  storage: Storage;
};

export class JournalFileTooLargeError extends EngineError {}
export class JournalFileContentError extends EngineError {}

const matchesContentType: Record<AttachmentContentType, (header: string) => boolean> = {
  "application/pdf": (header) => header.startsWith("%PDF-"),
  "image/jpeg": (header) => header.startsWith("\xff\xd8\xff"),
  "image/png": (header) => header.startsWith("\x89PNG\r\n\x1a\n"),
  "image/webp": (header) => header.startsWith("RIFF") && header.slice(8) === "WEBP",
  // The ftyp box alone is shared by other formats, including MP4.
  "image/heic": (header) => /^ftyp(?:heic|heix|hevc|hevx)$/.test(header.slice(4)),
};

const sha256 = (bytes: Uint8Array) => new BunCryptoHasher("sha256").update(bytes).digest("hex");

export type VerifiedFile = Pick<JournalFile, "fileName" | "contentType" | "size" | "sha256"> & {
  bytes: Uint8Array<ArrayBuffer>;
};

// Decodes a file sent in base64 and checks its size and that it is what it says it is.
export const readVerifiedFile = (args: AttachJournalFileArgs): VerifiedFile => {
  const { fileName, contentType, content } =
    ServicesSchema.JournalFilesSchema.AttachJournalFileArgsSchema.parse(args);

  const bytes = Uint8Array.fromBase64(content);

  if (bytes.length > ATTACHMENT_MAX_SIZE) {
    throw new JournalFileTooLargeError(`A file is at most ${ATTACHMENT_MAX_SIZE / 1024 / 1024} MB`);
  }

  if (!matchesContentType[contentType](String.fromCharCode(...bytes.subarray(0, 12)))) {
    throw new JournalFileContentError(`The file does not match ${contentType}`);
  }

  return {
    fileName,
    contentType,
    bytes,
    size: bytes.length,
    sha256: sha256(bytes),
  };
};

export const journalFileStorageKey = ({
  organizationId,
  journalEntryId,
  id,
  contentType,
}: Pick<JournalFile, "organizationId" | "journalEntryId" | "id" | "contentType">): string =>
  posix.join(
    ATTACHMENTS_STORAGE_PATH,
    organizationId,
    journalEntryId,
    `${id}.${ATTACHMENT_EXTENSIONS[contentType]}`,
  );

// Records the file and writes it to the storage, in the transaction of the caller: a failed write
// rolls the record back.
export const storeJournalFile = async ({
  tx,
  storage,
  organizationId,
  journalEntryId,
  file: { bytes, ...metadata },
}: {
  tx: Tx;
  storage: Storage;
  file: VerifiedFile;
} & Pick<JournalFile, "organizationId" | "journalEntryId">): Promise<JournalFile> => {
  const stored = await insertJournalFile({
    tx,
    values: { organizationId, journalEntryId, ...metadata },
  });
  const key = journalFileStorageKey(stored);

  try {
    await storage.put({
      key,
      body: new Blob([bytes], { type: metadata.contentType }),
    });
  } catch (err) {
    // A failed write may have left a partial file. This key belongs only to this insert.
    await storage.remove({ key }).catch((cleanupError: unknown) => {
      console.error("Failed to clean up an incomplete file", cleanupError);
    });
    throw err;
  }

  return stored;
};

// The documents which justify a journal entry: an invoice, a receipt, a contract. Any entry can
// carry some, whatever created it.
export class JournalFilesService extends ServiceContext {
  readonly #journalEntryId: JournalFile["journalEntryId"];
  readonly #storage: Storage;

  private constructor({ journalEntryId, storage, ...rest }: JournalFilesServiceArgs) {
    super(rest);
    this.#journalEntryId = journalEntryId;
    this.#storage = storage;
  }

  static create(args: JournalFilesServiceArgs): JournalFilesService {
    return new this(args);
  }

  attach(args: AttachJournalFileArgs): Promise<Result<JournalFile>> {
    return tryCatch(async () => {
      const file = readVerifiedFile(args);
      const journalEntryId = this.#journalEntryId;

      return this._withAuth(async (tx) => {
        const organizationId = await journalEntryOrganizationId({
          tx,
          journalEntryId,
          forWrite: true,
        });

        return storeJournalFile({
          tx,
          storage: this.#storage,
          organizationId,
          journalEntryId,
          file,
        });
      });
    });
  }

  list(): Promise<Result<JournalFile[]>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        await journalEntryOrganizationId({
          tx,
          journalEntryId: this.#journalEntryId,
        });
        return listJournalFiles({
          tx,
          journalEntryIds: [this.#journalEntryId],
        });
      }),
    );
  }

  read({ fileId }: FileId): Promise<Result<{ file: JournalFile; bytes: Uint8Array<ArrayBuffer> }>> {
    return tryCatch(async () => {
      const file = await this._withAuth((tx) =>
        getJournalFile({
          tx,
          journalEntryId: this.#journalEntryId,
          id: fileId,
        }),
      );
      const { stream } = await this.#storage.get({
        key: journalFileStorageKey(file),
      });

      // Verify the bounded file before sending a successful response, including for late stream errors.
      const bytes = new Uint8Array(file.size);
      let offset = 0;
      for await (const chunk of stream) {
        if (offset + chunk.length > file.size) {
          throw new Error("Stored file does not match its metadata");
        }
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== file.size || sha256(bytes) !== file.sha256) {
        throw new Error("Stored file does not match its metadata");
      }
      return { file, bytes };
    });
  }

  remove({ fileId }: FileId): Promise<Result<JournalFile>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        await journalEntryOrganizationId({
          tx,
          journalEntryId: this.#journalEntryId,
          forWrite: true,
        });
        const file = await deleteJournalFile({
          tx,
          journalEntryId: this.#journalEntryId,
          id: fileId,
        });
        // Roll back the row if storage fails, so the caller can retry the same idempotent removal.
        await this.#storage.remove({ key: journalFileStorageKey(file) });
        return file;
      }),
    );
  }
}

export class ListJournalFilesService extends ServiceContext {
  private constructor(args: DbUserContextArgs) {
    super(args);
  }

  static create(args: DbUserContextArgs): ListJournalFilesService {
    return new this(args);
  }

  list({
    journalEntryIds,
  }: {
    journalEntryIds: JournalFile["journalEntryId"][];
  }): Promise<Result<JournalFile[]>> {
    return tryCatch(() => this._withAuth((tx) => listJournalFiles({ tx, journalEntryIds })));
  }
}
