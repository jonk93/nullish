import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { type DbInstance, openDb } from "@usenullish/nullish-db";
import { createAuth } from "@usenullish/nullish-auth/server";
import { envAuthSecret, envAuthUrl } from "@usenullish/nullish-env";
import { AccountType, DbSchema, type PostgresDbInstance } from "@usenullish/nullish-schema/db";
import { assertNonNullish, nonNullish } from "@usenullish/nullish-common";
import type { ApiEnv } from "../../../src/api/types/api";
import { loadDbMiddleware } from "../../../src/api/middlewares/db";
import { loadAuthMiddleware } from "../../../src/api/middlewares/auth";
import { loadCallerMiddleware } from "../../../src/api/middlewares/caller";
import { BankRelationsSyncHandlers } from "../../../src/api/resources/_bank-relations+sync";
import { createOrganization, leafAccountId, resetDb } from "../../../../engine/tests/_test-utils";

const WALLET = "0x963ec454423cd543db08bc38fc7b3036b425b301";
const ENV = "NULLISH_FRANKENCOIN_INDEXER_URL";

describe("bank relations sync", () => {
  let instance: DbInstance;
  let db: PostgresDbInstance;
  let cookie: string;
  let bankRelationId: string;

  const indexer = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { query } = (await request.json()) as { query: string };

      const items = query.includes("eRC20Balances")
        ? [
            {
              txHash: `0x${"a".repeat(64)}`,
              created: `${Math.floor(Date.now() / 1000) - 3600}`,
              from: `0x${"1".repeat(40)}`,
              to: WALLET,
              amount: "1250000000000000000000",
              balanceFrom: "0",
              balanceTo: "1250000000000000000000",
            },
          ]
        : [];

      return Response.json({
        data: { page: { items, pageInfo: { hasNextPage: false, endCursor: null } } },
      });
    },
  });

  const sync = async ({
    id = bankRelationId,
    cookie: sessionCookie,
  }: { id?: string; cookie?: string } = {}): Promise<Response> => {
    const app = new OpenAPIHono<ApiEnv>();

    app.use("*", loadDbMiddleware({ db: instance }));
    app.use("*", loadAuthMiddleware({ db: instance, mail: null }));
    app.use("*", loadCallerMiddleware());

    const resource = BankRelationsSyncHandlers.create({ app });
    resource.useCustomMiddleware();
    resource.register();

    return await app.request(`/banking/relations/${id}/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(nonNullish(sessionCookie) && { Cookie: sessionCookie }),
      },
      body: "{}",
    });
  };

  beforeAll(async () => {
    const opened = await openDb();
    if (opened.status === "error") throw opened.err;

    instance = opened.result;
    db = instance.connection;

    await resetDb(db);

    const { headers, response } = await createAuth({
      db,
      env: {
        signUp: true,
        emailAndPassword: { autoSignIn: true },
        baseURL: envAuthUrl(),
        secret: envAuthSecret(),
      },
    }).api.signUpEmail({
      body: { email: "sync@test.local", password: "password-1234", name: "sync" },
      returnHeaders: true,
    });

    const [sessionCookie] = (headers.get("set-cookie") ?? "").split(";");
    assertNonNullish(sessionCookie);
    cookie = sessionCookie;

    const organizationId = await createOrganization(db, response.user.id);
    const [row] = await db
      .insert(DbSchema.Core.Bank.BankRelationsSchema)
      .values({
        organizationId,
        name: "Wallet",
        walletAddress: WALLET,
        walletChainId: 1,
        currency: "ZCHF",
        accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
      })
      .returning();
    assertNonNullish(row);
    bankRelationId = row.id;
  });

  afterEach(() => {
    delete process.env[ENV];
  });

  afterAll(async () => {
    await indexer.stop(true);
    await resetDb(db);
    await instance.close();
  });

  test("rejects the sync when it is not enabled, with the reason", async () => {
    const consoleError = spyOn(console, "error").mockImplementation(() => {});

    const response = await sync({ cookie });

    expect(response.ok).toBeFalse();
    expect(JSON.stringify(await response.json())).toContain("not enabled");
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  test("imports the transfers of the wallet", async () => {
    process.env[ENV] = indexer.url.href;

    const response = await sync({ cookie });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      movements: { inserted: 1, existing: 0, reconciled: 0 },
    });
  });

  test("rejects an invalid id", async () => {
    expect((await sync({ id: "invalid", cookie })).status).toBe(400);
  });

  test("rejects a request without session", async () => {
    expect((await sync()).status).toBe(401);
  });
});
