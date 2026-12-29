import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { sql } from "drizzle-orm";
import { type DbInstance, openDb } from "@usenullish/nullish-db";
import { createAuth } from "@usenullish/nullish-auth/server";
import { ApiSchema, ErrorCode } from "@usenullish/nullish-schema/server";
import { DbSchema, type PostgresDbInstance } from "@usenullish/nullish-schema/db";
import { assertNonNullish, nonNullish } from "@usenullish/nullish-common";
import type { ApiEnv } from "../../../src/api/types/api";
import { loadDbMiddleware } from "../../../src/api/middlewares/db";
import { loadAuthMiddleware } from "../../../src/api/middlewares/auth";
import { loadCallerMiddleware } from "../../../src/api/middlewares/caller";
import { BankMovementsDocumentsHandlers } from "../../../src/api/resources/_bank-movements+documents";
import { BankRelationsCardImportHandlers } from "../../../src/api/resources/_bank-relations+card-import";
import { TestStorage } from "./_test-workers";
import {
  createBankRelation,
  createBankStatement,
  createOrganization,
  randomDedupeHash,
  resetDb,
} from "../../../../engine/tests/_test-utils";
import { envAuthSecret, envAuthUrl } from "@usenullish/nullish-env";

const movements = DbSchema.Banking.Movements.MovementsSchema;

const storage = new TestStorage();

const PDF = Buffer.from("%PDF-1.7 receipt").toString("base64");

describe("bank movements documents and card import", () => {
  let instance: DbInstance;
  let db: PostgresDbInstance;
  let auth: ReturnType<typeof createAuth>;

  let userId: string;
  let cookie: string;
  let organizationId: string;
  let bankRelationId: string;
  let statementId: string;

  const signUp = async ({ email }: { email: string }): Promise<{ id: string; cookie: string }> => {
    const { headers, response } = await auth.api.signUpEmail({
      body: { email, password: "password-1234", name: email },
      returnHeaders: true,
    });

    const [sessionCookie] = (headers.get("set-cookie") ?? "").split(";");
    assertNonNullish(sessionCookie);

    return { id: response.user.id, cookie: sessionCookie };
  };

  const request = async ({
    path,
    method = "GET",
    body,
    cookie: sessionCookie,
    authorization,
  }: {
    path: string;
    method?: "GET" | "POST" | "DELETE";
    body?: unknown;
    cookie?: string;
    authorization?: string;
  }): Promise<Response> => {
    const app = new OpenAPIHono<ApiEnv>();

    app.use("*", loadDbMiddleware({ db: instance }));
    app.use("*", loadAuthMiddleware({ db: instance, mail: null }));
    app.use("*", loadCallerMiddleware());

    app.use("*", async (context, next) => {
      context.set("workers", { storage } as unknown as ApiEnv["Variables"]["workers"]);
      await next();
    });

    for (const resource of [
      BankMovementsDocumentsHandlers.create({ app }),
      BankRelationsCardImportHandlers.create({ app }),
    ]) {
      resource.useCustomMiddleware();
      resource.register();
    }

    return await app.request(path, {
      method,
      headers: {
        ...(nonNullish(sessionCookie) && { Cookie: sessionCookie }),
        ...(nonNullish(authorization) && { Authorization: authorization }),
        ...(nonNullish(body) && { "Content-Type": "application/json" }),
      },
      ...(nonNullish(body) && { body: JSON.stringify(body) }),
    });
  };

  const createMovement = async ({
    amount = 1000n,
    creditorReference = null,
  }: {
    amount?: bigint;
    creditorReference?: string | null;
  }): Promise<string> => {
    const [row] = await db
      .insert(movements)
      .values({
        organizationId,
        bankRelationId,
        statementId,
        bankReference: crypto.randomUUID(),
        dedupeHash: randomDedupeHash(),
        bookedOn: new Date("2026-10-05"),
        amount,
        currency: "CHF",
        creditorReference,
      })
      .returning();
    assertNonNullish(row);
    return row.id;
  };

  beforeAll(async () => {
    const opened = await openDb();

    if (opened.status === "error") {
      throw opened.err;
    }

    instance = opened.result;
    db = instance.connection;
    auth = createAuth({
      db,
      env: {
        signUp: true,
        emailAndPassword: { autoSignIn: true },
        baseURL: envAuthUrl(),
        secret: envAuthSecret(),
      },
    });

    await resetDb(db);

    const user = await signUp({ email: "bank-movements-documents@test.local" });
    userId = user.id;
    cookie = user.cookie;

    organizationId = await createOrganization(db, userId);
    bankRelationId = await createBankRelation(db, organizationId);
    statementId = await createBankStatement(db, { organizationId, bankRelationId });
  });

  afterAll(async () => {
    await db.execute(sql`TRUNCATE auth.apikeys;`);
    await resetDb(db);
    await instance.close();
  });

  const attach = (movementId: string, values: Record<string, unknown> = {}) =>
    request({
      path: `/banking/movements/${movementId}/documents`,
      method: "POST",
      cookie,
      body: { fileName: "hotel.pdf", contentType: "application/pdf", content: PDF, ...values },
    });

  test("attaches, lists, downloads and removes a receipt", async () => {
    const movementId = await createMovement({ amount: -11400n });
    const otherId = await createMovement({ amount: -500n });

    const attached = await attach(movementId);
    expect(attached.status).toBe(200);
    const {
      document: { id, sha256 },
    } = ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema.parse(
      await attached.json(),
    );
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);

    const list = await request({ path: `/banking/movements/${movementId}/documents`, cookie });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ data: [{ id, fileName: "hotel.pdf", size: 16 }] });

    const many = await request({
      path: `/banking/movement-documents?movementIds=${movementId},${otherId}`,
      cookie,
    });
    expect(many.status).toBe(200);
    expect(await many.json()).toMatchObject({ data: [{ id, movementId }] });

    const download = await request({
      path: `/banking/movements/${movementId}/documents/${id}/download`,
      cookie,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toBe("application/pdf");
    expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(download.headers.get("Cache-Control")).toBe("private, no-store");
    expect(download.headers.get("Content-Disposition")).toBe("inline; filename*=UTF-8''hotel.pdf");
    expect(await download.text()).toBe("%PDF-1.7 receipt");

    const removed = await request({
      path: `/banking/movements/${movementId}/documents/${id}`,
      method: "DELETE",
      cookie,
    });
    expect(removed.status).toBe(204);

    const gone = await request({
      path: `/banking/movements/${movementId}/documents/${id}/download`,
      cookie,
    });
    expect(gone.status).toBe(404);
  });

  test("refuses a file which is not what it says, with the reason", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const movementId = await createMovement({});

      const response = await attach(movementId, {
        content: Buffer.from("<html></html>").toString("base64"),
      });

      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        code: ErrorCode.REJECTED,
        error: "The file does not match application/pdf",
      });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test("returns the original binary photo with a safe download name", async () => {
    const movementId = await createMovement({});
    const photo = new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2, 255]);
    const response = await attach(movementId, {
      fileName: "Maître's receipt.exe",
      contentType: "image/jpeg",
      content: photo.toBase64(),
    });
    const {
      document: { id },
    } = ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema.parse(
      await response.json(),
    );
    const download = await request({
      path: `/banking/movements/${movementId}/documents/${id}/download`,
      cookie,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toBe(
      "inline; filename*=UTF-8''Ma%C3%AEtre%27s%20receipt.exe.jpg",
    );
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(photo);
  });

  test("reports a storage failure without disclosing the underlying error or losing the row", async () => {
    const movementId = await createMovement({});
    const response = await attach(movementId);
    const {
      document: { id },
    } = ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema.parse(
      await response.json(),
    );
    const path = ["/banking/movements", movementId, "documents", id].join("/");
    const log = spyOn(console, "error").mockImplementation(() => {});
    const remove = spyOn(storage, "remove").mockRejectedValueOnce(new Error("secret backend URL"));
    const get = spyOn(storage, "get").mockRejectedValueOnce(new Error("secret backend URL"));
    try {
      const removed = await request({ path, method: "DELETE", cookie });
      expect(removed.status).toBe(500);
      expect(await removed.json()).toMatchObject({
        code: ErrorCode.UNEXPECTED,
        error: "Failed to remove the receipt",
      });

      const read = await request({ path: path + "/download", cookie });
      expect(read.status).toBe(500);
      expect(await read.json()).toMatchObject({
        code: ErrorCode.UNEXPECTED,
        error: "Failed to read the receipt",
      });
      expect(log).toHaveBeenCalledTimes(2);

      const retried = await request({ path, method: "DELETE", cookie });
      expect(retried.status).toBe(204);
    } finally {
      get.mockRestore();
      remove.mockRestore();
      log.mockRestore();
    }
  });

  test("rejects malformed movement and document ids", async () => {
    expect((await request({ path: "/banking/movements/bad/documents", cookie })).status).toBe(400);
    expect(
      (
        await request({
          path: `/banking/movements/${crypto.randomUUID()}/documents/bad`,
          cookie,
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
  });

  test("refuses a bad list of movements", async () => {
    const response = await request({ path: "/banking/movement-documents?movementIds=abc", cookie });

    expect(response.status).toBe(400);
  });

  test("gives nothing to someone outside the organization", async () => {
    const movementId = await createMovement({});
    const attached = await attach(movementId);
    const {
      document: { id },
    } = ApiSchema.BankMovementsDocuments.BankMovementDocumentResponseSchema.parse(
      await attached.json(),
    );

    const stranger = await signUp({ email: "bank-movements-documents-stranger@test.local" });

    const list = await request({
      path: `/banking/movements/${movementId}/documents`,
      cookie: stranger.cookie,
    });
    expect(list.status).toBe(404);

    const many = await request({
      path: `/banking/movement-documents?movementIds=${movementId}`,
      cookie: stranger.cookie,
    });
    expect(await many.json()).toEqual({ data: [] });

    const download = await request({
      path: `/banking/movements/${movementId}/documents/${id}/download`,
      cookie: stranger.cookie,
    });
    expect(download.status).toBe(404);

    const strangerUpload = await request({
      path: `/banking/movements/${movementId}/documents`,
      method: "POST",
      cookie: stranger.cookie,
      body: { fileName: "x.pdf", contentType: "application/pdf", content: PDF },
    });
    expect(strangerUpload.status).toBe(404);
    const removed = await request({
      path: `/banking/movements/${movementId}/documents/${id}`,
      method: "DELETE",
      cookie: stranger.cookie,
    });
    expect(removed.status).toBe(404);
    const ownerRead = await request({
      path: `/banking/movements/${movementId}/documents/${id}/download`,
      cookie,
    });
    expect(ownerRead.status).toBe(200);
  });

  test("requires a session", async () => {
    const response = await request({ path: `/banking/movements/${crypto.randomUUID()}/documents` });

    expect(response.status).toBe(401);
  });

  test("rejects an impossible booking date before it can roll over to another month", async () => {
    const response = await request({
      path: "/banking/relations/" + bankRelationId + "/card-transactions/import",
      method: "POST",
      cookie,
      body: {
        source: {
          type: "transactions",
          transactions: [
            { bookedOn: { __date__: "2026-02-30" }, description: "Coffee", amount: "-4.50" },
          ],
        },
      },
    });
    expect(response.status).toBe(400);
  });

  test("refuses to import card transactions into a bank account", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request({
        path: `/banking/relations/${bankRelationId}/card-transactions/import`,
        method: "POST",
        cookie,
        body: {
          dryRun: true,
          source: { type: "csv", content: "Date;Description;Amount\n01.02.2026;Coffee;-4.50" },
        },
      });

      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: "Only a credit card can import card transactions",
      });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
