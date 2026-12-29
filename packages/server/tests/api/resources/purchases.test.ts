import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { sql } from "drizzle-orm";
import { type DbInstance, openDb } from "@usenullish/nullish-db";
import { createAuth } from "@usenullish/nullish-auth/server";
import { ApiSchema, ErrorCode } from "@usenullish/nullish-schema/server";
import { AccountType, DbSchema, type PostgresDbInstance } from "@usenullish/nullish-schema/db";
import { assertNonNullish, nonNullish } from "@usenullish/nullish-common";
import type { ApiEnv } from "../../../src/api/types/api";
import { loadDbMiddleware } from "../../../src/api/middlewares/db";
import { loadAuthMiddleware } from "../../../src/api/middlewares/auth";
import { loadCallerMiddleware } from "../../../src/api/middlewares/caller";
import { BankMovementsReconcileHandlers } from "../../../src/api/resources/_bank-movements+reconcile";
import { JournalFilesHandlers } from "../../../src/api/resources/_journal+files";
import { PurchasesHandlers } from "../../../src/api/resources/_purchases";
import { BankRelationsCardImportHandlers } from "../../../src/api/resources/_bank-relations+card-import";
import { TestStorage } from "./_test-workers";
import {
  createBankRelation,
  createBankStatement,
  createOrganization,
  leafAccountId,
  randomDedupeHash,
  resetDb,
} from "../../../../engine/tests/_test-utils";
import { envAuthSecret, envAuthUrl } from "@usenullish/nullish-env";

const movements = DbSchema.Banking.Movements.MovementsSchema;

const storage = new TestStorage();

const PDF = Buffer.from("%PDF-1.7 receipt").toString("base64");
const PDF_2 = Buffer.from("%PDF-1.7 second page").toString("base64");

describe("purchases, journal files and card import", () => {
  let instance: DbInstance;
  let db: PostgresDbInstance;
  let auth: ReturnType<typeof createAuth>;

  let userId: string;
  let cookie: string;
  let organizationId: string;
  let bankRelationId: string;
  let statementId: string;
  let expenseAccountId: string;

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
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    body?: unknown;
    cookie?: string;
    authorization?: string;
  }): Promise<Response> => {
    const app = new OpenAPIHono<ApiEnv>();

    app.use("*", loadDbMiddleware({ db: instance }));
    app.use("*", loadAuthMiddleware({ db: instance, mail: null }));
    app.use("*", loadCallerMiddleware());

    app.use("*", async (context, next) => {
      context.set("workers", {
        storage,
      } as unknown as ApiEnv["Variables"]["workers"]);
      await next();
    });

    for (const resource of [
      PurchasesHandlers.create({ app }),
      JournalFilesHandlers.create({ app }),
      BankMovementsReconcileHandlers.create({ app }),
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

    const user = await signUp({ email: "purchases@test.local" });
    userId = user.id;
    cookie = user.cookie;

    organizationId = await createOrganization(db, userId);
    bankRelationId = await createBankRelation(db, organizationId);
    statementId = await createBankStatement(db, {
      organizationId,
      bankRelationId,
    });
    expenseAccountId = await leafAccountId(db, organizationId, AccountType.EXPENSE);

    await db.insert(DbSchema.Ledger.Periods.PeriodsSchema).values({
      organizationId,
      startOn: new Date("2026-01-01"),
      endOn: new Date("2026-12-31"),
    });
  });

  afterAll(async () => {
    await db.execute(sql`TRUNCATE auth.apikeys;`);
    await resetDb(db);
    await instance.close();
  });

  const Api = ApiSchema.Purchases;

  const enter = (values: Record<string, unknown> = {}, session = cookie) =>
    request({
      path: `/organizations/${organizationId}/billing/purchases`,
      method: "POST",
      cookie: session,
      body: {
        supplier: "Hotel Example",
        issuedOn: { __date__: "2026-10-03" },
        dueOn: { __date__: "2026-11-02" },
        amount: { __bigint__: "11400" },
        currency: "CHF",
        expenseAccountId,
        file: {
          fileName: "hotel.pdf",
          contentType: "application/pdf",
          content: PDF,
        },
        ...values,
      },
    });

  const entered = async (values: Record<string, unknown> = {}) => {
    const response = await enter(values);
    expect(response.status).toBe(200);
    return Api.PurchaseResponseSchema.parse(await response.json()).purchase;
  };

  test("enters, lists, corrects and voids a purchase", async () => {
    const { purchase, remaining, files } = await entered();
    expect(remaining).toBe(11400n);
    expect(files).toMatchObject([
      { fileName: "hotel.pdf", journalEntryId: purchase.journalEntryId },
    ]);

    const list = await request({
      path: `/organizations/${organizationId}/billing/purchases?status=open&paid=false`,
      cookie,
    });
    expect(list.status).toBe(200);
    expect(
      Api.GetPurchasesResponseSchema.parse(await list.json()).data.map((row) => row.purchase.id),
    ).toContain(purchase.id);

    const none = await request({
      path: `/organizations/${organizationId}/billing/purchases?paid=true`,
      cookie,
    });
    expect(await none.json()).toEqual({ data: [] });

    const corrected = await request({
      path: `/billing/purchases/${purchase.id}`,
      method: "PATCH",
      cookie,
      body: {
        version: purchase.version,
        amount: { __bigint__: "12000" },
        description: "With breakfast",
      },
    });
    expect(corrected.status).toBe(200);
    expect(Api.PurchaseResponseSchema.parse(await corrected.json()).purchase).toMatchObject({
      purchase: { amount: 12000n, description: "With breakfast" },
      remaining: 12000n,
    });

    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const stale = await request({
        path: `/billing/purchases/${purchase.id}`,
        method: "PATCH",
        cookie,
        body: {
          version: purchase.version,
          amount: { __bigint__: "11400" },
          description: "An older edit",
        },
      });
      expect(stale.status).toBe(409);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }

    const read = await request({
      path: `/billing/purchases/${purchase.id}`,
      cookie,
    });
    expect(Api.PurchaseResponseSchema.parse(await read.json()).purchase.purchase.amount).toBe(
      12000n,
    );

    const voided = await request({
      path: `/billing/purchases/${purchase.id}/void`,
      method: "POST",
      cookie,
    });
    expect(voided.status).toBe(200);
    expect(Api.PurchaseResponseSchema.parse(await voided.json()).purchase).toMatchObject({
      purchase: { status: "void" },
      files: [{ fileName: "hotel.pdf" }],
    });
  });

  test("proposes the movement which pays a purchase and reconciles it, with a difference", async () => {
    const { purchase } = await entered({
      supplier: "Swisscom",
      file: undefined,
    });
    const movementId = await createMovement({ amount: -11400n });
    const withFee = await createMovement({ amount: -11500n });

    const movementMatches = await request({
      path: `/billing/purchases/${purchase.id}/movement-matches`,
      cookie,
    });
    expect(movementMatches.status).toBe(200);
    expect(
      Api.GetMovementMatchesResponseSchema.parse(await movementMatches.json()).data,
    ).toMatchObject([
      {
        movement: { id: movementId },
        reasons: ["amount", "date"],
        certain: true,
      },
    ]);

    const purchaseMatches = await request({
      path: `/banking/movements/${movementId}/purchase-matches`,
      cookie,
    });
    expect(
      Api.GetPurchaseMatchesResponseSchema.parse(await purchaseMatches.json()).data,
    ).toMatchObject([{ purchase: { id: purchase.id }, remaining: 11400n, certain: true }]);

    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const refused = await request({
        path: `/banking/movements/${withFee}/reconcile`,
        method: "POST",
        cookie,
        body: { type: "purchases", purchases: [{ purchaseId: purchase.id }] },
      });
      expect(refused.status).toBe(422);
      expect(await refused.json()).toMatchObject({
        code: ErrorCode.REJECTED,
        error: expect.stringContaining("The movement pays 11500, the purchases take 11400"),
      });
    } finally {
      log.mockRestore();
    }

    const reconciled = await request({
      path: `/banking/movements/${withFee}/reconcile`,
      method: "POST",
      cookie,
      body: {
        type: "purchases",
        purchases: [{ purchaseId: purchase.id, amount: { __bigint__: "11400" } }],
        differenceAccountId: expenseAccountId,
      },
    });
    expect(reconciled.status).toBe(200);
    expect(await reconciled.json()).toMatchObject({
      bankMovement: { status: "reconciled" },
    });

    const read = await request({
      path: `/billing/purchases/${purchase.id}`,
      cookie,
    });
    expect(Api.PurchaseResponseSchema.parse(await read.json()).purchase).toMatchObject({
      purchase: { status: "settled" },
      remaining: 0n,
      settlements: [{ movementId: withFee, amount: 11400n }],
    });
  });

  const attach = (journalEntryId: string, values: Record<string, unknown> = {}) =>
    request({
      path: `/accounting/journal/${journalEntryId}/files`,
      method: "POST",
      cookie,
      body: {
        fileName: "page-2.pdf",
        contentType: "application/pdf",
        content: PDF_2,
        ...values,
      },
    });

  test("attaches, lists, downloads and removes a file of a journal entry", async () => {
    const {
      purchase: { journalEntryId },
      files: [first],
    } = await entered();
    const { purchase: other } = await entered({
      supplier: "Other",
      file: undefined,
    });

    const attached = await attach(journalEntryId);
    expect(attached.status).toBe(200);
    const {
      file: { id, sha256 },
    } = ApiSchema.JournalFiles.JournalFileResponseSchema.parse(await attached.json());
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);

    const list = await request({
      path: `/accounting/journal/${journalEntryId}/files`,
      cookie,
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      data: [{ id: first?.id, fileName: "hotel.pdf", size: 16 }, { id }],
    });

    const many = await request({
      path: `/accounting/journal-files?journalEntryIds=${journalEntryId},${other.journalEntryId}`,
      cookie,
    });
    expect(many.status).toBe(200);
    expect(await many.json()).toMatchObject({
      data: [{ journalEntryId }, { id, journalEntryId }],
    });

    const download = await request({
      path: `/accounting/journal/${journalEntryId}/files/${first?.id}/download`,
      cookie,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toBe("application/pdf");
    expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(download.headers.get("Cache-Control")).toBe("private, no-store");
    expect(download.headers.get("Content-Disposition")).toBe("inline; filename*=UTF-8''hotel.pdf");
    expect(await download.text()).toBe("%PDF-1.7 receipt");

    const removed = await request({
      path: `/accounting/journal/${journalEntryId}/files/${id}`,
      method: "DELETE",
      cookie,
    });
    expect(removed.status).toBe(204);

    const gone = await request({
      path: `/accounting/journal/${journalEntryId}/files/${id}/download`,
      cookie,
    });
    expect(gone.status).toBe(404);
  });

  test("refuses a file which is not what it says, with the reason", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await enter({
        file: {
          fileName: "page.pdf",
          contentType: "application/pdf",
          content: Buffer.from("<html></html>").toString("base64"),
        },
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
    const {
      purchase: { journalEntryId },
    } = await entered({ file: undefined });
    const photo = new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2, 255]);
    const response = await attach(journalEntryId, {
      fileName: "Maître's receipt.exe",
      contentType: "image/jpeg",
      content: photo.toBase64(),
    });
    const {
      file: { id },
    } = ApiSchema.JournalFiles.JournalFileResponseSchema.parse(await response.json());
    const download = await request({
      path: `/accounting/journal/${journalEntryId}/files/${id}/download`,
      cookie,
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toBe(
      "inline; filename*=UTF-8''Ma%C3%AEtre%27s%20receipt.exe.jpg",
    );
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(photo);
  });

  test("hides storage errors and removes access even when physical deletion needs a retry", async () => {
    const {
      purchase: { journalEntryId },
      files: [file],
    } = await entered();
    const path = ["/accounting/journal", journalEntryId, "files", file?.id].join("/");
    const log = spyOn(console, "error").mockImplementation(() => {});
    const remove = spyOn(storage, "remove").mockRejectedValueOnce(new Error("secret backend URL"));
    const get = spyOn(storage, "get").mockRejectedValueOnce(new Error("secret backend URL"));
    try {
      const read = await request({ path: path + "/download", cookie });
      expect(read.status).toBe(500);
      expect(await read.json()).toMatchObject({
        code: ErrorCode.UNEXPECTED,
        error: "Failed to read the file",
      });
      const removed = await request({ path, method: "DELETE", cookie });
      expect(removed.status).toBe(204);
      expect(log).toHaveBeenCalledTimes(2);
      const hidden = await request({ path: path + "/download", cookie });
      expect(hidden.status).toBe(404);
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      get.mockRestore();
      remove.mockRestore();
      log.mockRestore();
    }
  });

  test("rejects malformed ids", async () => {
    expect((await request({ path: "/accounting/journal/bad/files", cookie })).status).toBe(400);
    expect((await request({ path: "/billing/purchases/bad", cookie })).status).toBe(400);
    expect(
      (
        await request({
          path: `/accounting/journal/${crypto.randomUUID()}/files/bad`,
          cookie,
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request({
          path: "/accounting/journal-files?journalEntryIds=abc",
          cookie,
        })
      ).status,
    ).toBe(400);
  });

  test("gives nothing to someone outside the organization", async () => {
    const {
      purchase: { id: purchaseId, journalEntryId },
      files: [file],
    } = await entered();
    const filesPath = `/accounting/journal/${journalEntryId}/files`;

    const { cookie: stranger } = await signUp({
      email: "purchases-stranger@test.local",
    });
    const log = spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(
        (
          await request({
            path: `/billing/purchases/${purchaseId}`,
            cookie: stranger,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request({
            path: `/billing/purchases/${purchaseId}`,
            method: "PATCH",
            cookie: stranger,
            body: { version: 1, supplier: "Mine" },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request({
            path: `/billing/purchases/${purchaseId}/void`,
            method: "POST",
            cookie: stranger,
          })
        ).status,
      ).toBe(404);

      const list = await request({
        path: `/organizations/${organizationId}/billing/purchases`,
        cookie: stranger,
      });
      expect(await list.json()).toEqual({ data: [] });
      expect((await enter({}, stranger)).status).not.toBe(200);

      expect((await request({ path: filesPath, cookie: stranger })).status).toBe(404);
      const many = await request({
        path: `/accounting/journal-files?journalEntryIds=${journalEntryId}`,
        cookie: stranger,
      });
      expect(await many.json()).toEqual({ data: [] });
      expect(
        (
          await request({
            path: `${filesPath}/${file?.id}/download`,
            cookie: stranger,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request({
            path: filesPath,
            method: "POST",
            cookie: stranger,
            body: {
              fileName: "x.pdf",
              contentType: "application/pdf",
              content: PDF_2,
            },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request({
            path: `${filesPath}/${file?.id}`,
            method: "DELETE",
            cookie: stranger,
          })
        ).status,
      ).toBe(404);
    } finally {
      log.mockRestore();
    }

    expect((await request({ path: `${filesPath}/${file?.id}/download`, cookie })).status).toBe(200);
  });

  test("requires a session", async () => {
    expect(
      (
        await request({
          path: `/accounting/journal/${crypto.randomUUID()}/files`,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await request({
          path: `/organizations/${organizationId}/billing/purchases`,
        })
      ).status,
    ).toBe(401);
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
            {
              bookedOn: { __date__: "2026-02-30" },
              description: "Coffee",
              amount: "-4.50",
            },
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
          source: {
            type: "csv",
            content: "Date;Description;Amount\n01.02.2026;Coffee;-4.50",
          },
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

  test("the receipt shortcut commits a payment and its file together", async () => {
    const movementId = await createMovement({ amount: -11400n });
    const result = await entered({ movementId, supplier: "Receipt shortcut" });
    expect(result).toMatchObject({
      purchase: { status: "settled" },
      remaining: 0n,
      settlements: [{ bankRelationId, movementId, bookedOn: new Date("2026-10-05") }],
    });
    expect(result.files).toHaveLength(1);
  });

  test("filters and pages the purchase list deterministically", async () => {
    const first = await entered({ supplier: "Search page alpha", file: undefined });
    const second = await entered({ supplier: "Search page beta", file: undefined });
    const ids = [first.purchase.id, second.purchase.id].sort();
    for (const [offset, id] of ids.entries()) {
      const response = await request({
        path: `/organizations/${organizationId}/billing/purchases?search=Search%20page&limit=1&offset=${offset}`,
        cookie,
      });
      expect(response.status).toBe(200);
      expect(
        Api.GetPurchasesResponseSchema.parse(await response.json()).data.map(
          (row) => row.purchase.id,
        ),
      ).toEqual([id]);
    }
    expect(
      (
        await request({
          path: `/organizations/${organizationId}/billing/purchases?limit=101`,
          cookie,
        })
      ).status,
    ).toBe(400);
  });
});
