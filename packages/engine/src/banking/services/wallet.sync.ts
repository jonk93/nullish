import type { DbUserContextArgs } from "@usenullish/nullish-db";
import {
  isArrayAtLeastOne,
  isNullish,
  nonNullish,
  type Option,
  type Result,
  tryCatch,
} from "@usenullish/nullish-common";
import { isWalletChainId, WALLET_CURRENCY } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import type { Services } from "@usenullish/nullish-schema/services";
import { EngineError } from "../../errors";
import { ServiceContext } from "../../_service/service";
import { getBankRelation } from "../../core/_helpers/bank-relations";
import {
  listSavingsActivities,
  listTransferReferences,
  listTransfers,
} from "../_helpers/frankencoin";
import { listImportedAmounts } from "../_helpers/movements";
import { savingsDedupeHash, toSavingsMovements } from "../_helpers/savings-movements";
import { listLatestClosingBalances } from "../_helpers/statements";
import { importWalletMovements, setWalletStartOn } from "../_helpers/wallet-import";
import { toWalletMovements } from "../_helpers/wallet-movements";
import { ReconcileWalletService } from "./_wallet.reconcile";

type BankRelation = Records["Core"]["BankRelations"]["Select"];
type SyncWalletArgs = Services["Banking"]["SyncWallet"]["Args"];
type SyncWalletResult = Services["Banking"]["SyncWallet"]["Result"];

export type SyncWalletServiceArgs = DbUserContextArgs & {
  bankRelationId: BankRelation["id"];
  indexerUrl: Option<string>;
  scheduled?: boolean;
};

// Leave recent transfers to the next sync in case their blocks are reorganized.
const FINALITY_MARGIN_SECONDS = 30 * 60;

class WalletSyncDisabledError extends EngineError {}
class WalletRequiredError extends EngineError {}
class WalletChangedError extends EngineError {}

export class SyncWalletService extends ServiceContext {
  readonly #args: SyncWalletServiceArgs;

  private constructor(args: SyncWalletServiceArgs) {
    super(args);
    this.#args = args;
  }

  static create(args: SyncWalletServiceArgs): SyncWalletService {
    return new this(args);
  }

  sync({ startOn }: SyncWalletArgs): Promise<Result<SyncWalletResult>> {
    return tryCatch(async () => {
      const { bankRelationId: id, indexerUrl, scheduled, userId, db } = this.#args;

      if (isNullish(indexerUrl)) {
        throw new WalletSyncDisabledError("The sync of wallets is not enabled on this instance");
      }

      const { wallet, from, previous } = await this._withAuth(async (tx) => {
        const wallet = await getBankRelation({ tx, id });
        const balances = await listLatestClosingBalances({ tx, bankRelationIds: [id] });
        const previous = balances.get(id);
        const from = previous?.on ?? startOn ?? firstSyncDate(wallet);
        return { wallet, from, previous };
      });

      const { walletAddress, walletChainId: chainId, currency } = wallet;
      if (
        isNullish(walletAddress) ||
        isNullish(chainId) ||
        !isWalletChainId(chainId) ||
        currency !== WALLET_CURRENCY
      ) {
        throw new WalletRequiredError(`Only a wallet in ${WALLET_CURRENCY} can be synced`);
      }

      if (scheduled && (!wallet.autoReconcile || wallet.autoReconcileBy !== userId)) {
        throw new WalletSyncDisabledError("Scheduled sync is no longer enabled for this user");
      }

      const args = {
        indexerUrl,
        chainId,
        walletAddress,
        period: {
          from: Math.floor(from.getTime() / 1000),
          to: Math.floor(Date.now() / 1000) - FINALITY_MARGIN_SECONDS,
        },
      };

      // No database locks or open transactions while the indexer answers.
      const movements = wallet.walletSavings
        ? await this.#savingsMovements({ args, previous })
        : toWalletMovements({
            chainId,
            walletAddress,
            transfers: await listTransfers(args),
            references: await listTransferReferences(args),
          });

      const { bankRelation, inserted } = await this._withAuth(async (tx) => {
        const current = await getBankRelation({ tx, id, lock: "update" });
        const fromDate = from.toISOString().slice(0, 10);
        if (
          current.walletAddress !== walletAddress ||
          current.walletChainId !== chainId ||
          current.walletSavings !== wallet.walletSavings ||
          current.currency !== currency ||
          current.organizationId !== wallet.organizationId ||
          current.accountId !== wallet.accountId ||
          current.autoReconcile !== wallet.autoReconcile ||
          current.autoReconcileBy !== wallet.autoReconcileBy ||
          (current.walletStartOn !== wallet.walletStartOn && current.walletStartOn !== fromDate)
        ) {
          throw new WalletChangedError("The wallet changed during sync, please sync it again");
        }

        const balances = await listLatestClosingBalances({ tx, bankRelationIds: [id] });
        const latest = balances.get(id);

        // Keep the first successful start date even if there was nothing final to import before
        // midnight on New Year's Eve. Until the first statement the user may choose another date.
        const bankRelation =
          isNullish(latest) && current.walletStartOn !== fromDate
            ? await setWalletStartOn({ tx, id, walletStartOn: fromDate })
            : current;
        const inserted = await importWalletMovements({ tx, bankRelation, latest, movements });
        return { bankRelation, inserted };
      });

      // Also without new transfers, as the invoice or the period might have been opened since.
      const reconciled =
        bankRelation.autoReconcile && nonNullish(bankRelation.autoReconcileBy)
          ? await ReconcileWalletService.create({ db, userId, bankRelation }).reconcile()
          : 0;

      return { movements: { inserted, existing: movements.length - inserted, reconciled } };
    });
  }

  async #savingsMovements({
    args,
    previous,
  }: {
    args: ListArgs;
    previous: Option<{ amount: bigint; on: Date }>;
  }) {
    const { chainId, walletAddress, period } = args;
    const activities = await listSavingsActivities(args);

    const dedupeHashes = activities
      .filter(({ created }) => created >= BigInt(period.from))
      .map((activity) => savingsDedupeHash({ chainId, ...activity }));

    const resume = isNullish(previous)
      ? undefined
      : {
          balance: previous.amount,
          imported: isArrayAtLeastOne(dedupeHashes)
            ? await this._withAuth((tx) =>
                listImportedAmounts({
                  tx,
                  bankRelationId: this.#args.bankRelationId,
                  dedupeHashes,
                }),
              )
            : new Map<string, bigint>(),
        };

    return await toSavingsMovements({
      chainId,
      walletAddress,
      from: period.from,
      activities,
      resume,
    });
  }
}

type ListArgs = Parameters<typeof listSavingsActivities>[0];

const firstSyncDate = ({ walletStartOn }: BankRelation): Date =>
  isNullish(walletStartOn)
    ? new Date(Date.UTC(new Date().getUTCFullYear(), 0, 1))
    : new Date(walletStartOn);
