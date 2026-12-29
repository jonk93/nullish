import { isNullish, nonNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import {
  BankMovementStatus,
  DbSchema,
  EXCHANGE_RATE_ONE,
  PurchaseStatus,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import type { Services } from "@usenullish/nullish-schema/services";
import { getCurrency, insertJournal } from "@usenullish/nullish-queries";
import { inArray } from "drizzle-orm";
import { EngineError } from "../../../errors";
import { toSignedBaseAmount } from "../../../_utils/currency";
import { MovementService, type MovementServiceArgs } from "../../../banking/services/_movement";
import { movementExchangeRate } from "../../../banking/_helpers/movements";
import { insertMovementJournalEntry } from "../../../banking/_helpers/movement-journal";
import { getAccountingSetting } from "../../../core/_helpers/accounting-settings";
import { getBankRelation } from "../../../core/_helpers/bank-relations";
import { getSystemAccounts } from "../../../ledger/_helpers/accounts-system";
import { getPurchase, summarizePurchases } from "../../_helpers/purchases";

type Movement = Records["Banking"]["Movements"]["Select"];
type Posting = Parameters<typeof insertJournal>[0]["values"]["postings"][number];

type ReconcileWithPurchasesArgs = Omit<
  Extract<Services["Banking"]["ReconcileMovement"]["Args"], { type: "purchases" }>,
  "type"
>;

export class PurchaseReconcileError extends EngineError {}

const { PurchasesSchema, PurchaseSettlementsSchema } = DbSchema.Billing.Purchases;

// A movement pays one or several purchases. It is booked against their clearing accounts, which
// the purchases were credited on when they were entered: the expense itself is not booked again.
// What the movement is worth more or less than the purchases is a difference: a tip, a fee or a
// discount in the same currency, an exchange gain or loss between two currencies or two rates.
export class ReconcilePurchasesService extends MovementService {
  private constructor(args: MovementServiceArgs) {
    super(args);
  }

  static create(args: MovementServiceArgs): ReconcilePurchasesService {
    return new this(args);
  }

  reconcile(args: ReconcileWithPurchasesArgs): Promise<Result<Movement>> {
    return this._withViewRefresh(() => tryCatch(() => this.#reconcile(args)));
  }

  #reconcile({
    purchases: parts,
    exchangeRate: rate,
    differenceAccountId,
  }: ReconcileWithPurchasesArgs): Promise<Movement> {
    return this._withAuth(async (tx) => {
      const movement = await this._loadMovement({ tx });
      const { organizationId } = movement;

      this._assertMovementUnreconciled({ movement });

      if (movement.amount >= 0n) {
        throw new PurchaseReconcileError("Only money which left the account pays a purchase");
      }

      if (new Set(parts.map(({ purchaseId }) => purchaseId)).size !== parts.length) {
        throw new PurchaseReconcileError("A purchase is listed twice");
      }

      // Locked in the order of their ids, so that two movements paying the same purchases wait
      // for each other instead of blocking each other.
      const purchases = [];
      for (const { purchaseId } of parts.toSorted((a, b) =>
        a.purchaseId.localeCompare(b.purchaseId),
      )) {
        purchases.push(await getPurchase({ tx, id: purchaseId, lock: "update" }));
      }

      const summaries = await summarizePurchases({ tx, purchases });

      const settlements = parts.map(({ purchaseId, amount }) => {
        const summary = summaries.find(({ purchase }) => purchase.id === purchaseId);

        if (summary === undefined || summary.purchase.organizationId !== organizationId) {
          throw new PurchaseReconcileError("Purchase not found");
        }

        const { purchase, remaining } = summary;

        if (purchase.status !== PurchaseStatus.OPEN) {
          throw new PurchaseReconcileError(
            `The purchase from ${purchase.supplier} is ${purchase.status}`,
          );
        }

        const part = amount ?? remaining;

        if (part <= 0n || part > remaining) {
          throw new PurchaseReconcileError(
            `Only ${remaining} remain due on the purchase from ${purchase.supplier}`,
          );
        }

        return { purchase, part, settled: part === remaining };
      });

      const paid = -movement.amount;
      const sameCurrency = settlements.every(
        ({ purchase }) => purchase.currency === movement.currency,
      );
      const [first] = settlements;

      const { baseCurrency } = await getAccountingSetting({
        tx,
        organizationId,
      });
      const exchangeRate = movementExchangeRate({
        baseCurrency,
        movement,
        // A purchase paid in its own currency is settled at its own rate, unless told otherwise.
        exchangeRate:
          rate ??
          (sameCurrency && movement.currency !== baseCurrency
            ? first?.purchase.exchangeRate
            : undefined),
      });

      const bankRelation = await getBankRelation({
        tx,
        id: movement.bankRelationId,
      });
      const description = settlements.map(({ purchase }) => purchase.supplier).join(", ");

      const posting = ({
        amount,
        ...rest
      }: Pick<Posting, "accountId" | "currency" | "exchangeRate"> & {
        amount: bigint;
      }): Posting => ({
        ...rest,
        description,
        vatRateId: null,
        debit: amount > 0n ? amount : 0n,
        credit: amount < 0n ? -amount : 0n,
      });

      const postings = [
        // Each clearing account at the rate its purchase was booked with, the bank at the rate
        // of the payment.
        ...settlements.map(({ purchase, part }) =>
          posting({
            accountId: purchase.clearingAccountId,
            amount: part,
            currency: purchase.currency,
            exchangeRate: purchase.exchangeRate,
          }),
        ),
        posting({
          accountId: bankRelation.accountId,
          amount: -paid,
          currency: movement.currency,
          exchangeRate,
        }),
      ];

      if (sameCurrency) {
        const difference = paid - settlements.reduce((sum, { part }) => sum + part, 0n);

        if (difference !== 0n) {
          if (isNullish(differenceAccountId)) {
            throw new PurchaseReconcileError(
              `The movement pays ${paid}, the purchases take ${paid - difference}. Correct the amount of the purchase, pay only a part of it, or give the account of the difference`,
            );
          }

          postings.push(
            posting({
              accountId: differenceAccountId,
              amount: difference,
              currency: movement.currency,
              exchangeRate,
            }),
          );
        }
      }

      // What is left in the base currency, rounded as the journal does it.
      const currencies = new Map(
        await Promise.all(
          [...new Set([baseCurrency, ...postings.map(({ currency }) => currency)])].map(
            async (code) => [code, (await getCurrency({ tx, code })).decimals] as const,
          ),
        ),
      );
      const baseDecimals = currencies.get(baseCurrency) ?? 0;

      const rest = postings.reduce(
        (sum, { debit, credit, currency, exchangeRate: postingRate }) =>
          sum +
          toSignedBaseAmount({
            amount: (debit ?? 0n) - (credit ?? 0n),
            exchangeRate: postingRate ?? EXCHANGE_RATE_ONE,
            decimalsShift: baseDecimals - (currencies.get(currency) ?? baseDecimals),
          }),
        0n,
      );

      if (rest !== 0n) {
        postings.push(
          posting({
            accountId: await this.#exchangeDifferenceAccountId({
              tx,
              organizationId,
              loss: rest < 0n,
              // Between two currencies the difference account can take the whole difference, e.g.
              // to book the fee of a card with it.
              differenceAccountId: sameCurrency ? undefined : differenceAccountId,
            }),
            amount: -rest,
            currency: baseCurrency,
            exchangeRate: EXCHANGE_RATE_ONE,
          }),
        );
      }

      await tx.insert(PurchaseSettlementsSchema).values(
        settlements.map(({ purchase, part }) => ({
          organizationId,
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

      const {
        entry: { id: journalEntryId },
      } = await insertJournal({
        tx,
        values: {
          entry: {
            organizationId,
            validOn: movement.bookedOn,
            reference: null,
          },
          postings,
        },
      });

      await insertMovementJournalEntry({
        tx,
        organizationId,
        movementId: movement.id,
        journalEntryId,
      });

      return await this._updateMovementStatus({
        tx,
        movementId: movement.id,
        status: BankMovementStatus.RECONCILED,
      });
    });
  }

  async #exchangeDifferenceAccountId({
    tx,
    organizationId,
    loss,
    differenceAccountId,
  }: {
    tx: Parameters<typeof getSystemAccounts>[0]["tx"];
    organizationId: Movement["organizationId"];
    loss: boolean;
    differenceAccountId: ReconcileWithPurchasesArgs["differenceAccountId"];
  }): Promise<string> {
    if (nonNullish(differenceAccountId)) {
      return differenceAccountId;
    }

    const accounts = await getSystemAccounts({ tx, organizationId });
    const accountId =
      accounts[
        loss ? SystemAccountPurpose.EXCHANGE_RATE_LOSSES : SystemAccountPurpose.EXCHANGE_RATE_GAINS
      ]?.accountId;

    if (isNullish(accountId)) {
      throw new PurchaseReconcileError(
        `The payment leaves an exchange ${loss ? "loss" : "gain"}. Set the system accounts for exchange gains and losses, or give the account of the difference`,
      );
    }

    return accountId;
  }
}
