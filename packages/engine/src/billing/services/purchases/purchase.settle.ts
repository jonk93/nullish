import { type Result, tryCatch } from "@usenullish/nullish-common";
import { BankMovementStatus, DbSchema, PurchaseStatus } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import { inArray } from "drizzle-orm";
import { EngineError } from "../../../errors";
import { MovementService, type MovementServiceArgs } from "../../../banking/services/_movement";
import { prepareAccountJournal } from "../../../banking/services/_account.reconcile";
import { movementExchangeRate } from "../../../banking/_helpers/movements";
import { insertMovementJournalEntry } from "../../../banking/_helpers/movement-journal";
import { getAccountingSetting } from "../../../core/_helpers/accounting-settings";
import { getBankRelation } from "../../../core/_helpers/bank-relations";
import { CreateJournalService } from "../../../ledger/services/journal/journal.create";
import { getPurchase, summarizePurchases } from "../../_helpers/purchases";

type Movement = Records["Banking"]["Movements"]["Select"];
type SettleArgs = Services["Purchases"]["Settle"]["Args"] & {
  // Value of one unit of the currency of the movement in the base currency, when they differ.
  exchangeRate?: number;
};

export class PurchaseSettlementError extends EngineError {}

const { PurchasesSchema, PurchaseSettlementsSchema } = DbSchema.Billing.Purchases;

// A movement pays one or several purchases. It is booked against their clearing account, which
// the purchases were credited on when they were entered: the expense itself is not booked again.
export class SettlePurchasesService extends MovementService {
  readonly #args: MovementServiceArgs;

  private constructor(args: MovementServiceArgs) {
    super(args);

    this.#args = args;
  }

  static create(args: MovementServiceArgs): SettlePurchasesService {
    return new this(args);
  }

  settle({ exchangeRate: rate, ...args }: SettleArgs): Promise<Result<Movement>> {
    return this._withViewRefresh(() =>
      tryCatch(async () => {
        const { purchases: allocations } =
          ServicesSchema.PurchasesSchema.SettlePurchasesArgsSchema.parse(args);

        return await this._withAuth(async (tx) => {
          const movement = await this._loadMovement({ tx });

          this._assertMovementUnreconciled({ movement });

          if (movement.amount >= 0n) {
            throw new PurchaseSettlementError("Only money which left the account pays a purchase");
          }

          if (
            new Set(allocations.map(({ purchaseId }) => purchaseId)).size !== allocations.length
          ) {
            throw new PurchaseSettlementError("A purchase is listed twice");
          }

          // Locked in the order of their ids, so that two movements paying the same purchases wait
          // for each other instead of blocking each other.
          const purchases = [];
          for (const { purchaseId } of allocations.toSorted((a, b) =>
            a.purchaseId.localeCompare(b.purchaseId),
          )) {
            purchases.push(await getPurchase({ tx, id: purchaseId, lock: "update" }));
          }

          const summaries = await summarizePurchases({ tx, purchases });
          const [first] = purchases;

          if (first === undefined) {
            throw new PurchaseSettlementError("No purchase to settle");
          }

          let total = 0n;
          const settlements = allocations.map(({ purchaseId, amount }) => {
            const summary = summaries.find(({ purchase }) => purchase.id === purchaseId);

            if (
              summary === undefined ||
              summary.purchase.organizationId !== movement.organizationId
            ) {
              throw new PurchaseSettlementError("Purchase not found");
            }

            const { purchase, remaining } = summary;

            if (purchase.status !== PurchaseStatus.OPEN) {
              throw new PurchaseSettlementError(
                `The purchase from ${purchase.supplier} is ${purchase.status}`,
              );
            }

            if (purchase.currency !== movement.currency) {
              throw new PurchaseSettlementError(
                `The purchase from ${purchase.supplier} is in ${purchase.currency}, the movement in ${movement.currency}`,
              );
            }

            if (purchase.clearingAccountId !== first.clearingAccountId) {
              throw new PurchaseSettlementError(
                "An invoice to pay and an expense already paid cannot be settled by the same movement",
              );
            }

            const part = amount ?? remaining;

            if (part <= 0n || part > remaining) {
              throw new PurchaseSettlementError(
                `Only ${remaining} remain due on the purchase from ${purchase.supplier}`,
              );
            }

            total += part;

            return { purchase, part, settled: part === remaining };
          });

          // Nothing is left on the clearing account: a tip or a discount is corrected on the
          // purchase first.
          if (total !== -movement.amount) {
            throw new PurchaseSettlementError(
              `The movement pays ${-movement.amount}, the purchases take ${total}. Void the purchase and enter it again with what was paid, or settle only a part`,
            );
          }

          await tx.insert(PurchaseSettlementsSchema).values(
            settlements.map(({ purchase, part }) => ({
              organizationId: movement.organizationId,
              purchaseId: purchase.id,
              movementId: movement.id,
              amount: part,
            })),
          );

          const settledIds = settlements
            .filter(({ settled }) => settled)
            .map(({ purchase }) => purchase.id);

          if (settledIds.length > 0) {
            await tx
              .update(PurchasesSchema)
              .set({ status: PurchaseStatus.SETTLED })
              .where(inArray(PurchasesSchema.id, settledIds));
          }

          const { baseCurrency } = await getAccountingSetting({
            tx,
            organizationId: movement.organizationId,
          });
          const bankRelation = await getBankRelation({ tx, id: movement.bankRelationId });
          const { db, userId } = this.#args;

          const {
            entry: { id: journalEntryId },
          } = await CreateJournalService.create({
            db,
            userId,
            organizationId: movement.organizationId,
          }).__createInTx__({
            tx,
            values: prepareAccountJournal({
              movement,
              bankRelation,
              accountId: first.clearingAccountId,
              description: settlements.map(({ purchase }) => purchase.supplier).join(", "),
              vatRateId: undefined,
              exchangeRate: movementExchangeRate({ baseCurrency, movement, exchangeRate: rate }),
            }),
          });

          await insertMovementJournalEntry({
            tx,
            organizationId: movement.organizationId,
            movementId: movement.id,
            journalEntryId,
          });

          return await this._updateMovementStatus({
            tx,
            movementId: movement.id,
            status: BankMovementStatus.RECONCILED,
          });
        });
      }),
    );
  }
}
