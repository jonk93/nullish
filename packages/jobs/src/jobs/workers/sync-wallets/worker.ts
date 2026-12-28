import { and, eq, isNotNull } from "drizzle-orm";
import { isNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import { envFrankencoinIndexerUrl } from "@usenullish/nullish-env";
import { SyncWalletService } from "@usenullish/nullish-engine/banking";
import { DbSchema } from "@usenullish/nullish-schema/db";
import { withDbContext } from "../../../_db";

export class SyncWalletsWorker {
  private constructor() {}

  static create(): SyncWalletsWorker {
    return new this();
  }

  run(): Promise<Result<void>> {
    return tryCatch(async () => {
      await withDbContext(async (dbContext) => {
        const { BankRelationsSchema } = DbSchema.Core.Bank;

        // The wallets of every organization, hence without a user. Only their ids are read here, the
        // sync itself runs as the user who enabled it.
        const wallets = await dbContext.exec((tx) =>
          tx
            .select({
              bankRelationId: BankRelationsSchema.id,
              userId: BankRelationsSchema.autoReconcileBy,
            })
            .from(BankRelationsSchema)
            .where(
              and(
                eq(BankRelationsSchema.autoReconcile, true),
                isNotNull(BankRelationsSchema.autoReconcileBy),
              ),
            ),
        );

        for (const { bankRelationId, userId } of wallets) {
          if (isNullish(userId)) {
            continue;
          }

          const result = await SyncWalletService.create({
            db: dbContext.connection,
            userId,
            bankRelationId,
            scheduled: true,
            indexerUrl: envFrankencoinIndexerUrl(),
          }).sync({});

          // A wallet that cannot be synced does not hold back the others.
          if (result.status === "error") {
            console.error(`Wallet ${bankRelationId} could not be synced`, result.err);
          }
        }
      });
    });
  }
}
