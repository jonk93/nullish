import { type Result, tryCatch } from "@usenullish/nullish-common";
import { createStorage } from "@usenullish/nullish-storage/create";
import { StoragePath } from "@usenullish/nullish-schema/jobs";
import { cleanupJournalFiles } from "@usenullish/nullish-engine/ledger";
import { withDbContext } from "../../../_db";

// A PDF can only be downloaded while the result of its job, which holds the document id, is kept (one hour).
const PDF_RETENTION_MS = 2 * 60 * 60 * 1000;

export class PdfCleanupWorker {
  private constructor() {}

  static create(): PdfCleanupWorker {
    return new this();
  }

  run(): Promise<Result<void>> {
    return tryCatch(async () => {
      const storage = createStorage();

      const modifiedBefore = new Date(Date.now() - PDF_RETENTION_MS);

      await Promise.all([
        ...Object.values(StoragePath).map((path) => storage.delete({ path, modifiedBefore })),
        withDbContext((db) => cleanupJournalFiles({ db: db.connection, storage })),
      ]);
    });
  }
}
