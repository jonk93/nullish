import { isNullish, nonNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import type { DbUserContextArgs, Tx } from "@usenullish/nullish-db";
import {
  BankMovementStatus,
  EXCHANGE_RATE_ONE,
  PurchaseStatus,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import {
  commonPaymentRate,
  purchasePaymentTotals,
  type Services,
} from "@usenullish/nullish-schema/services";
import { getCurrency, insertJournal } from "@usenullish/nullish-queries";
import { EngineError, VersionConflictError } from "../../../errors";
import { ServiceContext } from "../../../_service/service";
import type { MovementServiceArgs } from "../../../banking/services/_movement";
import {
  getMovement,
  movementExchangeRate,
  updateMovement,
} from "../../../banking/_helpers/movements";
import { insertMovementJournalEntry } from "../../../banking/_helpers/movement-journal";
import { getAccountingSetting } from "../../../core/_helpers/accounting-settings";
import { getBankRelation } from "../../../core/_helpers/bank-relations";
import { getSystemAccounts } from "../../../ledger/_helpers/accounts-system";
import { lockPurchases } from "../../_helpers/purchases";
import { assertPurchasePayment } from "../../_helpers/purchase-matches";
import { correctBooking, recordSettlements } from "../../_helpers/purchase-booking";

type Movement = Records["Banking"]["Movements"]["Select"];
type Posting = Parameters<typeof insertJournal>[0]["values"]["postings"][number];
type ReconcileWithPurchasesArgs = Omit<
  Extract<Services["Banking"]["ReconcileMovement"]["Args"], { type: "purchases" }>,
  "type"
>;
type Payment = DbUserContextArgs & { tx: Tx; movement: Movement; args: ReconcileWithPurchasesArgs };

export class PurchaseReconcileError extends EngineError {}

export class ReconcilePurchasesService extends ServiceContext {
  readonly #args: MovementServiceArgs;

  private constructor(args: MovementServiceArgs) {
    super(args);
    this.#args = args;
  }

  static create(args: MovementServiceArgs): ReconcilePurchasesService {
    return new this(args);
  }

  reconcile(args: ReconcileWithPurchasesArgs): Promise<Result<Movement>> {
    return this._withViewRefresh(() =>
      tryCatch(() =>
        this._withAuthAndStream(async (tx) => {
          const { db, userId, movementId } = this.#args;
          const movement = await lockPayment({ tx, movementId });
          return settlePurchases({ tx, db, userId, movement, args });
        }),
      ),
    );
  }
}

// Always lock the movement first, including when entering a receipt from the statement.
export const lockPayment = async ({
  tx,
  movementId,
  organizationId,
}: {
  tx: Tx;
  movementId: string;
  organizationId?: string;
}) => {
  const movement = await getMovement({ tx, id: movementId, lock: "no key update" });
  if (organizationId && movement.organizationId !== organizationId) {
    throw new PurchaseReconcileError("Payment not found");
  }
  await assertPurchasePayment({ tx, movement });
  return movement;
};

const allocate = async ({
  tx,
  db,
  userId,
  movement,
  args: { purchases: parts, differenceAccountId },
}: Payment) => {
  const { organizationId } = movement;
  const purchaseIds = parts.map(({ purchaseId }) => purchaseId);
  if (new Set(purchaseIds).size !== parts.length) {
    throw new PurchaseReconcileError("A purchase is listed twice");
  }
  const locked = await lockPurchases({ tx, organizationId, purchaseIds });
  const allocations = [];
  for (const { purchaseId, amount, version, correct } of parts) {
    const current = locked.get(purchaseId);
    if (!current) throw new PurchaseReconcileError("Purchase not found");
    const { purchase, remaining, settled } = current;
    if (nonNullish(version) && version !== purchase.version) throw new VersionConflictError();
    if (purchase.status !== PurchaseStatus.OPEN) {
      throw new PurchaseReconcileError(
        `The purchase from ${purchase.supplier} is ${purchase.status}`,
      );
    }
    if (differenceAccountId === purchase.clearingAccountId) {
      throw new PurchaseReconcileError("A payment difference cannot go back to a clearing account");
    }
    if (correct) {
      if (
        parts.length !== 1 ||
        amount !== undefined ||
        differenceAccountId ||
        version === undefined ||
        purchase.currency !== movement.currency
      ) {
        throw new PurchaseReconcileError(
          "Correct one purchase in the payment currency with its version and no other allocation",
        );
      }
      const part = -movement.amount;
      const updated = await correctBooking({
        tx,
        db,
        userId,
        purchase,
        settled,
        next: { ...purchase, amount: settled + part },
      });
      return [{ purchase: updated, part, settled, remaining: part }];
    }
    if (amount === undefined && purchase.currency !== movement.currency) {
      throw new PurchaseReconcileError(
        `Specify how much of this payment to apply in ${purchase.currency}`,
      );
    }
    const part = amount ?? remaining;
    if (part <= 0n || part > remaining) {
      throw new PurchaseReconcileError(
        `Only ${remaining} remain due on the purchase from ${purchase.supplier}`,
      );
    }
    allocations.push({ purchase, part, settled, remaining });
  }
  return allocations;
};

type Allocations = Awaited<ReturnType<typeof allocate>>;

const exchangeAccount = async ({
  tx,
  organizationId,
  loss,
}: {
  tx: Tx;
  organizationId: string;
  loss: boolean;
}) => {
  const accounts = await getSystemAccounts({ tx, organizationId });
  const purpose = loss
    ? SystemAccountPurpose.EXCHANGE_RATE_LOSSES
    : SystemAccountPurpose.EXCHANGE_RATE_GAINS;
  const account = accounts[purpose];
  if (!account)
    throw new PurchaseReconcileError("Set the system accounts for exchange gains and losses");
  return account.accountId;
};

const paymentPostings = async ({
  tx,
  movement,
  args: { exchangeRate: rate, differenceAccountId },
  settlements,
}: Payment & { settlements: Allocations }): Promise<Posting[]> => {
  const { organizationId } = movement;
  const paid = -movement.amount;
  const sameCurrency = settlements.every(({ purchase }) => purchase.currency === movement.currency);
  const [{ baseCurrency }, bank] = await Promise.all([
    getAccountingSetting({ tx, organizationId }),
    getBankRelation({ tx, id: movement.bankRelationId }),
  ]);
  const exchangeRate = movementExchangeRate({
    baseCurrency,
    movement,
    exchangeRate: rate ?? commonPaymentRate({ items: settlements, currency: movement.currency }),
  });
  const codes = new Set([
    baseCurrency,
    movement.currency,
    ...settlements.map(({ purchase }) => purchase.currency),
  ]);
  const decimals = new Map(
    await Promise.all(
      [...codes].map(async (code) => [code, (await getCurrency({ tx, code })).decimals] as const),
    ),
  );
  const shift = (currency: string) => {
    const base = decimals.get(baseCurrency);
    const unit = decimals.get(currency);
    if (isNullish(base) || isNullish(unit)) throw new PurchaseReconcileError("Unknown currency");
    return base - unit;
  };
  const description = settlements.map(({ purchase }) => purchase.supplier).join(", ");
  const postings: Posting[] = [];
  const post = ({
    accountId,
    amount,
    currency = baseCurrency,
    rate = EXCHANGE_RATE_ONE,
  }: {
    accountId: string;
    amount: bigint;
    currency?: string;
    rate?: number;
  }) => {
    if (amount === 0n) return;
    postings.push({
      accountId,
      currency,
      exchangeRate: rate,
      description,
      vatRateId: null,
      debit: amount > 0n ? amount : 0n,
      credit: amount < 0n ? -amount : 0n,
    });
  };

  const { difference, fx, adjustments } = purchasePaymentTotals({
    paid,
    exchangeRate,
    decimalsShift: shift(movement.currency),
    sameCurrency,
    allocations: settlements.map(({ purchase, part, settled }) => ({
      amount: part,
      settled,
      exchangeRate: purchase.exchangeRate,
      decimalsShift: shift(purchase.currency),
    })),
  });
  for (const [index, { purchase, part }] of settlements.entries()) {
    const { currency, exchangeRate: rate, clearingAccountId: accountId } = purchase;
    post({ accountId, amount: part, currency, rate });
    // Keep the foreign amount intact. Only the rounding correction uses base currency.
    post({ accountId, amount: adjustments[index] ?? 0n });
  }
  post({
    accountId: bank.accountId,
    amount: -paid,
    currency: movement.currency,
    rate: exchangeRate,
  });
  if (difference !== 0n) {
    if (!differenceAccountId) {
      throw new PurchaseReconcileError(
        `The movement pays ${paid}, the purchases take ${paid - difference}. Correct the amount of the purchase, pay only a part of it, or give the account of the difference`,
      );
    }
    post({
      accountId: differenceAccountId,
      amount: difference,
      currency: movement.currency,
      rate: exchangeRate,
    });
  }
  if (fx !== 0n) {
    const account =
      !sameCurrency && differenceAccountId
        ? differenceAccountId
        : await exchangeAccount({ tx, organizationId, loss: fx > 0n });
    if (settlements.some(({ purchase }) => purchase.clearingAccountId === account)) {
      throw new PurchaseReconcileError(
        "An exchange difference cannot go back to a clearing account",
      );
    }
    post({ accountId: account, amount: fx });
  }
  return postings;
};

export const settlePurchases = async (payment: Payment): Promise<Movement> => {
  const { tx, movement } = payment;
  const { id: movementId, organizationId } = movement;
  const settlements = await allocate(payment);
  const postings = await paymentPostings({ ...payment, settlements });
  await recordSettlements({ tx, organizationId, movementId, settlements });
  const { entry } = await insertJournal({
    tx,
    values: {
      entry: { organizationId, validOn: movement.bookedOn, reference: null },
      postings,
    },
  });
  await insertMovementJournalEntry({ tx, organizationId, movementId, journalEntryId: entry.id });
  return updateMovement({ tx, movementId, values: { status: BankMovementStatus.RECONCILED } });
};
