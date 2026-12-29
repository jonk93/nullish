import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import { DbSchema, MembershipRole } from "@usenullish/nullish-schema/db";
import type { Storage as StorageTypes } from "@usenullish/nullish-schema/storage";
import { Storage } from "@usenullish/nullish-storage";
import { MovementDocumentsService } from "../../../src/banking/services/movement.documents";
import {
  TEST_USER_ID,
  TEST_OTHER_USER_ID,
  createBankRelation,
  createBankStatement,
  createOrganization,
  resetDb,
  seedUsers,
} from "../../_test-utils";

const movements = DbSchema.Banking.Movements.MovementsSchema;
const documents = DbSchema.Banking.MovementDocuments.MovementDocumentsSchema;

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

describe("banking/services/movement.documents", () => {
  let organizationId: string;
  let movementId: string;
  let storage: MemoryStorage;

  const service = (id = movementId) =>
    MovementDocumentsService.create({ db, userId: TEST_USER_ID, movementId: id, storage });

  const pdf = { fileName: "hotel.pdf", contentType: "application/pdf" as const, content: PDF };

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
    const bankRelationId = await createBankRelation(db, organizationId);
    const statementId = await createBankStatement(db, { organizationId, bankRelationId });

    const [movement] = await db
      .insert(movements)
      .values({
        organizationId,
        bankRelationId,
        statementId,
        dedupeHash: "a".repeat(64),
        bookedOn: new Date("2026-01-15"),
        amount: -11400n,
        currency: "CHF",
      })
      .returning();
    assertNonNullish(movement);
    movementId = movement.id;
  });

  test("attaches a receipt and keeps its file in the storage", async () => {
    const result = await service().attach(pdf);

    expect(result).toMatchObject({
      status: "success",
      result: {
        organizationId,
        movementId,
        fileName: "hotel.pdf",
        contentType: "application/pdf",
        size: 18,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    assertNonNullish(result.status === "success" ? result.result : undefined);

    const [key] = [...storage.files.keys()];
    expect(key).toBe(
      `receipts/${organizationId}/${movementId}/${result.status === "success" ? result.result.id : ""}.pdf`,
    );
  });

  test("lists the receipts of the movement and gives one back", async () => {
    const attached = await service().attach(pdf);
    await service().attach({ fileName: "scan.png", contentType: "image/png", content: PNG });
    assertNonNullish(attached.status === "success" ? attached.result : undefined);
    const documentId = attached.status === "success" ? attached.result.id : "";

    const list = await service().list();
    expect(list).toMatchObject({
      status: "success",
      result: [{ fileName: "hotel.pdf" }, { fileName: "scan.png" }],
    });

    const read = await service().read({ documentId });
    expect(read.status).toBe("success");
    if (read.status === "success") {
      expect(await new Response(read.result.bytes).text()).toBe("%PDF-1.7 a receipt");
      expect(read.result.document.fileName).toBe("hotel.pdf");
    }
  });

  test("removes a receipt and its file", async () => {
    const attached = await service().attach(pdf);
    const documentId = attached.status === "success" ? attached.result.id : "";

    expect((await service().remove({ documentId })).status).toBe("success");

    expect(storage.files.size).toBe(0);
    expect(await db.select().from(documents).where(eq(documents.movementId, movementId))).toEqual(
      [],
    );
  });

  describe("errors", () => {
    test("refuses the same file twice on a movement", async () => {
      await service().attach(pdf);

      expect(await service().attach({ ...pdf, fileName: "copy.pdf" })).toMatchObject({
        status: "error",
        err: { message: "This file is already attached to the movement" },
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

    test("retains a receipt when removal fails and lets the user retry", async () => {
      const attached = await service().attach(pdf);
      if (attached.status === "error") throw attached.err;

      const documentId = attached.result.id;
      const remove = spyOn(storage, "remove").mockRejectedValueOnce(new Error("unavailable"));
      try {
        expect((await service().remove({ documentId })).status).toBe("error");
        expect((await service().read({ documentId })).status).toBe("success");
        expect((await service().remove({ documentId })).status).toBe("success");
        expect(storage.files.size).toBe(0);
      } finally {
        remove.mockRestore();
      }
    });

    test.each([["short"], ["%PDF-1.7 X receipt"], ["longer than the stored receipt"]])(
      "rejects a modified receipt (%s)",
      async (replacement) => {
        const attached = await service().attach(pdf);
        if (attached.status === "error") throw attached.err;
        const [key] = storage.files.keys();
        assertNonNullish(key);
        storage.files.set(key, Buffer.from(replacement));
        expect((await service().read({ documentId: attached.result.id })).status).toBe("error");
      },
    );

    test("distinguishes a HEIC photo from an MP4 file with the same container", async () => {
      const image = { fileName: "photo.heic", contentType: "image/heic" as const };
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
        err: { message: "A receipt is at most 5 MB" },
      });
      expect((await service().attach({ ...pdf, content: allowed })).status).toBe("success");
    });

    test("keeps no row when the file cannot be stored", async () => {
      storage.failing = true;

      expect((await service().attach(pdf)).status).toBe("error");
      expect(storage.files.size).toBe(0);
      expect(await db.select().from(documents).where(eq(documents.movementId, movementId))).toEqual(
        [],
      );
    });

    test("reviewers can read receipts but cannot upload or delete them", async () => {
      await db.insert(DbSchema.Core.Memberships.MembershipsSchema).values({
        userId: TEST_OTHER_USER_ID,
        organizationId,
        role: MembershipRole.REVIEWER,
      });
      const reviewer = MovementDocumentsService.create({
        db,
        userId: TEST_OTHER_USER_ID,
        movementId,
        storage,
      });
      expect(await reviewer.attach(pdf)).toMatchObject({
        status: "error",
        err: { message: "Bank movement not found" },
      });
      expect(storage.files.size).toBe(0);
      const attached = await service().attach(pdf);
      if (attached.status === "error") throw attached.err;
      const documentId = attached.result.id;
      expect((await reviewer.read({ documentId })).status).toBe("success");
      expect((await reviewer.remove({ documentId })).status).toBe("error");
      expect(storage.files.size).toBe(1);
    });

    test("refuses the receipt of another movement", async () => {
      const attached = await service().attach(pdf);
      const documentId = attached.status === "success" ? attached.result.id : "";

      const other = service(crypto.randomUUID());

      expect((await other.read({ documentId })).status).toBe("error");
      expect((await other.remove({ documentId })).status).toBe("error");
      expect(storage.files.size).toBe(1);
    });
  });
});
