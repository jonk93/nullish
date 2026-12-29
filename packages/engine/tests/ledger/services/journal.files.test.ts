import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import { AccountType, DbSchema, MembershipRole } from "@usenullish/nullish-schema/db";
import type { Storage as StorageTypes } from "@usenullish/nullish-schema/storage";
import { Storage } from "@usenullish/nullish-storage";
import {
  JournalFilesService,
  withJournalFileUpload,
  cleanupJournalFiles,
  readVerifiedFile,
} from "../../../src/ledger/services/journal/journal.files";
import { CreateJournalService } from "../../../src/ledger/services/journal/journal.create";
import { DbJournal } from "../../../src/ledger/composites/journal";
import {
  TEST_USER_ID,
  TEST_OTHER_USER_ID,
  createOrganization,
  resetDb,
  seedUsers,
} from "../../_test-utils";

const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
const files = DbSchema.Ledger.JournalFiles.JournalEntryFilesSchema;

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

class MemoryStorage extends Storage {
  readonly files = new Map<string, Uint8Array>();
  failing = false;

  override async put({ key, body }: StorageTypes["Put"]["Args"]): Promise<void> {
    this.files.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
    if (this.failing) {
      throw new Error("Upload failed after writing");
    }
  }

  override get({ key }: StorageTypes["Get"]["Args"]): Promise<StorageTypes["Get"]["Result"]> {
    const file = this.files.get(key);

    if (file === undefined) {
      return Promise.reject(new Error(`Storage file not found for key: ${key}`));
    }

    return Promise.resolve({ stream: new Blob([file]).stream() });
  }

  override remove({ key }: StorageTypes["Remove"]["Args"]): Promise<void> {
    this.files.delete(key);
    return Promise.resolve();
  }

  override delete(): Promise<void> {
    return Promise.resolve();
  }
}

const base64 = (text: string): string => Buffer.from(text, "latin1").toString("base64");

const PDF = base64("%PDF-1.7 a receipt");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString(
  "base64",
);

describe("ledger/services/journal.files", () => {
  let organizationId: string;
  let journalEntryId: string;
  let storage: MemoryStorage;

  const service = (id = journalEntryId) =>
    JournalFilesService.create({
      db,
      userId: TEST_USER_ID,
      journalEntryId: id,
      storage,
    });

  const pdf = {
    fileName: "hotel.pdf",
    contentType: "application/pdf" as const,
    content: PDF,
  };

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await resetDb(db);
    await client.close();
  });

  beforeEach(async () => {
    storage = new MemoryStorage();
    organizationId = await createOrganization(db, TEST_USER_ID);

    await db.insert(DbSchema.Ledger.Periods.PeriodsSchema).values({
      organizationId,
      startOn: new Date("2026-01-01"),
      endOn: new Date("2026-12-31"),
    });

    const rows = await db
      .select({
        id: accounts.id,
        parentId: accounts.parentId,
        type: accounts.type,
      })
      .from(accounts)
      .where(eq(accounts.organizationId, organizationId));
    const parents = new Set(rows.map(({ parentId }) => parentId));
    const leaf = (type: AccountType): string =>
      rows.find((row) => row.type === type && !parents.has(row.id))?.id ?? "";

    // Any journal entry carries files, here one booked by hand.
    const posting = {
      description: "Hotel",
      currency: "CHF",
      exchangeRate: 1,
      vatRateId: null,
    };
    const created = await CreateJournalService.create({
      db,
      userId: TEST_USER_ID,
      organizationId,
    }).create({
      values: {
        entry: { validOn: new Date("2026-01-15"), reference: null },
        postings: [
          {
            ...posting,
            accountId: leaf(AccountType.EXPENSE),
            debit: 11400n,
            credit: 0n,
          },
          {
            ...posting,
            accountId: leaf(AccountType.ASSET),
            debit: 0n,
            credit: 11400n,
          },
        ],
      },
    });
    if (created.status === "error") throw created.err;
    journalEntryId = created.result.entry.id;
  });

  test("attaches a receipt and keeps its file in the storage", async () => {
    const result = await service().attach(pdf);

    expect(result).toMatchObject({
      status: "success",
      result: {
        organizationId,
        journalEntryId,
        fileName: "hotel.pdf",
        contentType: "application/pdf",
        size: 18,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    assertNonNullish(result.status === "success" ? result.result : undefined);

    const [key] = [...storage.files.keys()];
    expect(key).toBe(
      `receipts/${organizationId}/${journalEntryId}/${result.status === "success" ? result.result.id : ""}.pdf`,
    );
  });

  test("lists the files of the journal entry and gives one back", async () => {
    const attached = await service().attach(pdf);
    await service().attach({
      fileName: "scan.png",
      contentType: "image/png",
      content: PNG,
    });
    assertNonNullish(attached.status === "success" ? attached.result : undefined);
    const fileId = attached.status === "success" ? attached.result.id : "";

    const list = await service().list();
    expect(list).toMatchObject({
      status: "success",
      result: [{ fileName: "hotel.pdf" }, { fileName: "scan.png" }],
    });

    const read = await service().read({ fileId });
    expect(read.status).toBe("success");
    if (read.status === "success") {
      expect(await new Response(read.result.bytes).text()).toBe("%PDF-1.7 a receipt");
      expect(read.result.file.fileName).toBe("hotel.pdf");
    }
  });

  test("removes a receipt and its file", async () => {
    const attached = await service().attach(pdf);
    const fileId = attached.status === "success" ? attached.result.id : "";

    expect((await service().remove({ fileId })).status).toBe("success");

    expect(storage.files.size).toBe(0);
    expect(await db.select().from(files).where(eq(files.journalEntryId, journalEntryId))).toEqual(
      [],
    );
  });

  test("keeps the journal entry as long as it has files", async () => {
    const attached = await service().attach(pdf);
    if (attached.status === "error") throw attached.err;
    const store = DbJournal.create({ db, userId: TEST_USER_ID });

    expect(await store.delete({ pKey: journalEntryId })).toMatchObject({
      status: "error",
      err: { message: "This journal entry has files: remove them before deleting it" },
    });

    await service().remove({ fileId: attached.result.id });
    expect((await store.delete({ pKey: journalEntryId })).status).toBe("success");
  });

  describe("errors", () => {
    test("refuses the same file twice on a journal entry", async () => {
      await service().attach(pdf);

      expect(await service().attach({ ...pdf, fileName: "copy.pdf" })).toMatchObject({
        status: "error",
        err: { message: "This file is already attached to the journal entry" },
      });
    });

    test("creates only one file for two concurrent uploads", async () => {
      const results = await Promise.all([service().attach(pdf), service().attach(pdf)]);
      expect(results.map(({ status }) => status).sort()).toEqual(["error", "success"]);
      expect(storage.files.size).toBe(1);
      expect(await service().list()).toMatchObject({
        status: "success",
        result: [{ fileName: pdf.fileName }],
      });
    });

    test("commits removal and retries the storage deletion after an outage", async () => {
      const attached = await service().attach(pdf);
      if (attached.status === "error") throw attached.err;

      const fileId = attached.result.id;
      const remove = spyOn(storage, "remove").mockRejectedValueOnce(new Error("unavailable"));
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await service().remove({ fileId })).status).toBe("success");
        expect(log).toHaveBeenCalledTimes(1);
        expect((await service().read({ fileId })).status).toBe("error");
        expect(storage.files.size).toBe(1);
        await cleanupJournalFiles({ db, storage, fileId });
        await cleanupJournalFiles({ db, storage, fileId });
        expect(remove).toHaveBeenCalledTimes(2);
        expect(storage.files.size).toBe(0);
      } finally {
        remove.mockRestore();
        log.mockRestore();
      }
    });

    test("a full batch of failed deletions cannot starve later entries", async () => {
      await client`INSERT INTO system.journal_file_removals (id, organization_id, journal_entry_id, content_type, queued_at)
        SELECT gen_random_uuid(), ${organizationId}, ${journalEntryId}, 'application/pdf', now() - interval '1 day'
        FROM generate_series(1,100)`;
      const id = crypto.randomUUID();
      await client`INSERT INTO system.journal_file_removals (id, organization_id, journal_entry_id, content_type, queued_at)
        VALUES (${id}, ${organizationId}, ${journalEntryId}, 'application/pdf', now() - interval '1 hour')`;
      const fail = spyOn(storage, "remove").mockRejectedValue(new Error("offline"));
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        await cleanupJournalFiles({ db, storage });
        expect(log).toHaveBeenCalledTimes(100);
        fail.mockRestore();
        await cleanupJournalFiles({ db, storage });
        expect(
          await client`SELECT id FROM system.journal_file_removals WHERE id=${id}`,
        ).toHaveLength(0);
      } finally {
        fail.mockRestore();
        log.mockRestore();
        await client`DELETE FROM system.journal_file_removals WHERE organization_id = ${organizationId}`;
      }
    });

    test("keeps the original bytes when a deletion rolls back", async () => {
      const attached = await service().attach(pdf);
      if (attached.status === "error") throw attached.err;
      const fileId = attached.result.id;
      await expect(
        db.transaction(async (tx) => {
          await tx.delete(files).where(eq(files.id, fileId));
          throw new Error("aborted");
        }),
      ).rejects.toThrow("aborted");
      await cleanupJournalFiles({ db, storage, fileId });
      expect((await service().read({ fileId })).status).toBe("success");
    });

    test("removes a completed upload if a later write rolls back the transaction", async () => {
      const attempt = withJournalFileUpload({
        db,
        storage,
        run: (store) =>
          db.transaction(async (tx) => {
            await store({ tx, organizationId, journalEntryId, file: readVerifiedFile(pdf) });
            expect(storage.files.size).toBe(1);
            throw new Error("aborted");
          }),
      });
      await expect(attempt).rejects.toThrow("aborted");
      expect(storage.files.size).toBe(0);
      expect(await service().list()).toMatchObject({ result: [] });
    });

    test("keeps a committed file when the acknowledgement was lost", async () => {
      const attempt = withJournalFileUpload({
        db,
        storage,
        run: async (store) => {
          await db.transaction((tx) =>
            store({ tx, organizationId, journalEntryId, file: readVerifiedFile(pdf) }),
          );
          throw new Error("lost acknowledgement");
        },
      });
      await expect(attempt).rejects.toThrow("lost acknowledgement");
      expect(storage.files.size).toBe(1);
      expect(await service().list()).toMatchObject({ result: [{ fileName: pdf.fileName }] });
    });

    test.each([["short"], ["%PDF-1.7 X receipt"], ["longer than the stored receipt"]])(
      "rejects a modified receipt (%s)",
      async (replacement) => {
        const attached = await service().attach(pdf);
        if (attached.status === "error") throw attached.err;
        const [key] = storage.files.keys();
        assertNonNullish(key);
        storage.files.set(key, Buffer.from(replacement));
        expect((await service().read({ fileId: attached.result.id })).status).toBe("error");
      },
    );

    test("distinguishes a HEIC photo from an MP4 file with the same container", async () => {
      const image = {
        fileName: "photo.heic",
        contentType: "image/heic" as const,
      };
      expect((await service().attach({ ...image, content: base64("....ftypmp42") })).status).toBe(
        "error",
      );
      expect((await service().attach({ ...image, content: base64("....ftypheic") })).status).toBe(
        "success",
      );
    });

    test("refuses a file which is not what it says", async () => {
      const result = await service().attach({
        fileName: "page.pdf",
        contentType: "application/pdf",
        content: base64("<html><script>alert(1)</script></html>"),
      });

      expect(result).toMatchObject({
        status: "error",
        err: { message: "The file does not match application/pdf" },
      });
      expect(storage.files.size).toBe(0);
    });

    test.each([
      ["../../etc/passwd"],
      ["a/b.pdf"],
      ["a\\b.pdf"],
      [" "],
      [".."],
      ["a\u202Efdp.exe"],
      ["a\u007fb.pdf"],
    ])("refuses the file name %p", async (fileName) => {
      expect((await service().attach({ ...pdf, fileName })).status).toBe("error");
    });

    test("checks the decoded limit when one byte above 5 MB has the same base64 length", async () => {
      const bytes = Buffer.alloc(5 * 1024 * 1024 + 1);
      bytes.write("%PDF-");
      const content = bytes.toString("base64");
      const allowed = bytes.subarray(0, -1).toString("base64");
      expect(content.length).toBe(allowed.length);
      expect(await service().attach({ ...pdf, content })).toMatchObject({
        status: "error",
        err: { message: "A file is at most 5 MB" },
      });
      expect((await service().attach({ ...pdf, content: allowed })).status).toBe("success");
    });

    test("keeps no row when the file cannot be stored", async () => {
      storage.failing = true;

      expect((await service().attach(pdf)).status).toBe("error");
      expect(storage.files.size).toBe(0);
      expect(await db.select().from(files).where(eq(files.journalEntryId, journalEntryId))).toEqual(
        [],
      );
    });

    test("reviewers can read receipts but cannot upload or delete them", async () => {
      await db.insert(DbSchema.Core.Memberships.MembershipsSchema).values({
        userId: TEST_OTHER_USER_ID,
        organizationId,
        role: MembershipRole.REVIEWER,
      });
      const reviewer = JournalFilesService.create({
        db,
        userId: TEST_OTHER_USER_ID,
        journalEntryId,
        storage,
      });
      expect(await reviewer.attach(pdf)).toMatchObject({
        status: "error",
        err: { message: "Journal entry not found" },
      });
      expect(storage.files.size).toBe(0);
      const attached = await service().attach(pdf);
      if (attached.status === "error") throw attached.err;
      const fileId = attached.result.id;
      expect((await reviewer.read({ fileId })).status).toBe("success");
      expect((await reviewer.remove({ fileId })).status).toBe("error");
      expect(storage.files.size).toBe(1);
    });

    test("refuses the file of another journal entry", async () => {
      const attached = await service().attach(pdf);
      const fileId = attached.status === "success" ? attached.result.id : "";

      const other = service(crypto.randomUUID());

      expect((await other.read({ fileId })).status).toBe("error");
      expect((await other.remove({ fileId })).status).toBe("error");
      expect(storage.files.size).toBe(1);
    });
  });
});
