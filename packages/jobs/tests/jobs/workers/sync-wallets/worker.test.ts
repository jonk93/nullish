import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { envDbUrl } from "@usenullish/nullish-env";
import { SyncWalletService } from "@usenullish/nullish-engine/banking";
import { AccountType, DbSchema } from "@usenullish/nullish-schema/db";
import {
  TEST_USER_ID,
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
} from "../../../../../engine/tests/_test-utils";
import { SyncWalletsWorker } from "../../../../src/jobs/workers/sync-wallets/worker";

const bankRelations = DbSchema.Core.Bank.BankRelationsSchema;

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

describe("SyncWalletsWorker", () => {
  let enabledIds: string[];

  const createWallet = async ({
    organizationId,
    walletChainId,
    autoReconcile,
  }: {
    organizationId: string;
    walletChainId: number;
    autoReconcile: boolean;
  }): Promise<string> =>
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT auth.set_current_user_id(${TEST_USER_ID})`);
      const [row] = await tx
        .insert(bankRelations)
        .values({
          organizationId,
          name: "Wallet",
          currency: "ZCHF",
          walletAddress: "0x963ec454423cd543db08bc38fc7b3036b425b301",
          walletChainId,
          autoReconcile,
          accountId: await leafAccountId(db, organizationId, AccountType.ASSET),
        })
        .returning();
      assertNonNullish(row);
      return row.id;
    });

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);

    const organizationId = await createOrganization(db, TEST_USER_ID);
    enabledIds = [
      await createWallet({ organizationId, walletChainId: 1, autoReconcile: true }),
      await createWallet({ organizationId, walletChainId: 100, autoReconcile: true }),
    ];
    await createWallet({ organizationId, walletChainId: 8453, autoReconcile: false });
  });

  afterAll(async () => {
    await resetDb(db);
    await client.close();
  });

  test("syncs the enabled wallets as the user who enabled them, despite the failure of one", async () => {
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    const create = spyOn(SyncWalletService, "create");
    const sync = spyOn(SyncWalletService.prototype, "sync").mockResolvedValue({
      status: "error",
      err: new Error("boom"),
    });

    try {
      const result = await SyncWalletsWorker.create().run();

      expect(result.status).toBe("success");
      expect(sync).toHaveBeenCalledTimes(2);
      expect(create.mock.calls.map(([{ bankRelationId }]) => bankRelationId).toSorted()).toEqual(
        enabledIds.toSorted() as (typeof create.mock.calls)[0][0]["bankRelationId"][],
      );
      expect(create.mock.calls.every(([{ userId }]) => userId === TEST_USER_ID)).toBeTrue();
      expect(consoleError).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
      create.mockRestore();
      sync.mockRestore();
    }
  });

  test("leaves out a wallet whose user is gone", async () => {
    const sync = spyOn(SyncWalletService.prototype, "sync");
    await db
      .update(bankRelations)
      .set({ autoReconcileBy: null })
      .where(eq(bankRelations.autoReconcile, true));

    try {
      await SyncWalletsWorker.create().run();
      expect(sync).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
    }
  });
});
