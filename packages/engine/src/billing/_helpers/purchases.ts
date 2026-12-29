import { type Tx, selectMany } from "@usenullish/nullish-db";
import { isNullish, nonNullish } from "@usenullish/nullish-common";
import { BankMovementStatus, DbSchema, PurchaseStatus } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import type { Services } from "@usenullish/nullish-schema/services";
import type { LockStrength } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { EngineError } from "../../errors";
import { toBaseAmount } from "../../_utils/currency";
import { getAccountingSetting } from "../../core/_helpers/accounting-settings";
import { listJournalFiles } from "../../ledger/_helpers/journal-files";

type Purchase = Records["Billing"]["Purchases"]["Select"];
type PurchaseSettlement = Records["Billing"]["PurchaseSettlements"]["Select"];
type Movement = Records["Banking"]["Movements"]["Select"];
type PurchaseSummary = Services["Purchases"]["Summary"];
type PurchaseMatch = Services["Purchases"]["Match"];
type MatchReasons = PurchaseMatch["reasons"];

export class PurchaseNotFoundError extends EngineError {}
export class JournalEntryOfPurchaseError extends EngineError {}

const { PurchasesSchema, PurchaseSettlementsSchema } = DbSchema.Billing.Purchases;
const Schemas = RecordsSchema.Billing.PurchasesSchema;

export const getPurchase = async ({
  tx,
  id,
  lock,
}: {
  tx: Tx;
  id: Purchase["id"];
  lock?: LockStrength;
}): Promise<Purchase> => {
  const [purchase] = await selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: eq(PurchasesSchema.id, id),
    lock,
  });

  if (purchase === undefined) {
    throw new PurchaseNotFoundError("Purchase not found");
  }

  return purchase;
};

export const listPurchases = ({
  tx,
  organizationId,
  status,
  paid,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
  status?: Purchase["status"];
  paid?: Purchase["paid"];
}): Promise<Purchase[]> =>
  selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: and(
      eq(PurchasesSchema.organizationId, organizationId),
      status === undefined ? undefined : eq(PurchasesSchema.status, status),
      paid === undefined ? undefined : eq(PurchasesSchema.paid, paid),
    ),
    orderBy: [desc(PurchasesSchema.issuedOn), asc(PurchasesSchema.id)],
  });

// The purchase a journal entry books or reverses, if any: such an entry follows its purchase.
export const findPurchaseOfJournalEntry = async ({
  tx,
  journalEntryId,
}: {
  tx: Tx;
  journalEntryId: Purchase["journalEntryId"];
}): Promise<Purchase | undefined> => {
  const [purchase] = await selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: or(
      eq(PurchasesSchema.journalEntryId, journalEntryId),
      eq(PurchasesSchema.voidJournalEntryId, journalEntryId),
    ),
  });

  return purchase;
};

// The journal changes the booking of a purchase only through its purchase.
export const assertJournalEntryNotOfPurchase = async (
  args: Parameters<typeof findPurchaseOfJournalEntry>[0],
): Promise<void> => {
  const purchase = await findPurchaseOfJournalEntry(args);

  if (purchase !== undefined) {
    throw new JournalEntryOfPurchaseError(
      `This journal entry books the purchase from ${purchase.supplier}: correct or void the purchase instead`,
    );
  }
};

export const listPurchaseSettlements = ({
  tx,
  purchaseIds,
}: {
  tx: Tx;
  purchaseIds: Purchase["id"][];
}): Promise<PurchaseSettlement[]> =>
  purchaseIds.length === 0
    ? Promise.resolve([])
    : selectMany({
        tx,
        table: PurchaseSettlementsSchema,
        schema: Schemas.SelectPurchaseSettlementsSchema,
        where: inArray(PurchaseSettlementsSchema.purchaseId, purchaseIds),
        orderBy: [asc(PurchaseSettlementsSchema.createdAt), asc(PurchaseSettlementsSchema.id)],
      });

// What remains due is never stored: it is the amount minus what the movements have paid. The
// files of a purchase are those of the journal entry which books it.
export const summarizePurchases = async ({
  tx,
  purchases,
}: {
  tx: Tx;
  purchases: Purchase[];
}): Promise<PurchaseSummary[]> => {
  const [files, settlements] = await Promise.all([
    listJournalFiles({
      tx,
      journalEntryIds: purchases.map(({ journalEntryId }) => journalEntryId),
    }),
    listPurchaseSettlements({ tx, purchaseIds: purchases.map(({ id }) => id) }),
  ]);

  return purchases.map((purchase) => {
    const own = settlements.filter(({ purchaseId }) => purchaseId === purchase.id);
    const settled = own.reduce((sum, { amount }) => sum + amount, 0n);

    return {
      purchase,
      settled,
      remaining: purchase.amount - settled,
      files: files.filter(({ journalEntryId }) => journalEntryId === purchase.journalEntryId),
      settlements: own,
    };
  });
};

const DAY = 24 * 60 * 60 * 1000;
// A card books a purchase a few days later, and the day before in another time zone.
const PAID_DAYS_BEFORE = 1;
const PAID_DAYS_AFTER = 10;
// An invoice is rarely paid long after it was due.
const DUE_DAYS_AFTER = 60;
// Between two currencies the bank applies its own rate and fee: about the same is close enough.
const ABOUT_PERCENT = 3n;

const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

// A card statement shortens and decorates the name of a merchant: one word in common, of at least
// four letters, is enough to recognize it.
const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9äöüéèàç]+/)
    .filter((word) => word.length >= 4);

export type MatchContext = {
  baseCurrency: string;
  // By currency code, the decimals of the base currency minus those of the currency.
  decimalsShifts: ReadonlyMap<string, number>;
};

const sameAmount = ({
  movement,
  purchase,
  remaining,
  context: { baseCurrency, decimalsShifts },
}: {
  movement: Movement;
  purchase: Purchase;
  remaining: bigint;
  context: MatchContext;
}): "exact" | "about" | "no" => {
  const paid = -movement.amount;

  if (purchase.currency === movement.currency) {
    return remaining === paid ? "exact" : "no";
  }

  const decimalsShift = decimalsShifts.get(purchase.currency);

  // What a movement in a foreign currency is worth is only known once it is booked.
  if (movement.currency !== baseCurrency || isNullish(decimalsShift)) {
    return "no";
  }

  const expected = toBaseAmount({
    amount: remaining,
    exchangeRate: purchase.exchangeRate,
    decimalsShift,
  });
  const difference = paid > expected ? paid - expected : expected - paid;

  return difference * 100n <= expected * ABOUT_PERCENT ? "about" : "no";
};

// Why a movement could be the payment of a purchase, and whether its amount is the exact one.
export const matchPurchase = ({
  movement,
  purchase,
  remaining,
  context,
}: {
  movement: Movement;
  purchase: Purchase;
  remaining: bigint;
  context: MatchContext;
}): { reasons: MatchReasons; exact: boolean } => {
  const reasons: MatchReasons = [];

  const reference = isNullish(purchase.paymentReference)
    ? ""
    : normalize(purchase.paymentReference);
  const texts = [
    movement.creditorReference,
    movement.counterpartyIban,
    movement.communication,
    movement.description,
    movement.bankReference,
  ]
    .filter(nonNullish)
    .map(normalize);

  if (reference.length >= 6 && texts.some((text) => text.includes(reference))) {
    reasons.push("reference");
  }

  const amount = sameAmount({ movement, purchase, remaining, context });

  if (amount !== "no") {
    reasons.push("amount");
  }

  const days = (movement.bookedOn.getTime() - purchase.issuedOn.getTime()) / DAY;
  const lastDay = purchase.paid
    ? PAID_DAYS_AFTER
    : ((purchase.dueOn ?? purchase.issuedOn).getTime() - purchase.issuedOn.getTime()) / DAY +
      DUE_DAYS_AFTER;

  if (days >= -PAID_DAYS_BEFORE && days <= lastDay) {
    reasons.push("date");
  }

  const supplier = words(purchase.supplier);
  const counterparty = words(
    [movement.counterpartyName, movement.description].filter(nonNullish).join(" "),
  );

  if (supplier.some((word) => counterparty.includes(word))) {
    reasons.push("supplier");
  }

  return { reasons, exact: amount === "exact" };
};

// Worth proposing: its reference or its amount matches, or it is the supplier around that date,
// e.g. a restaurant bill paid with a tip.
export const isCandidate = (reasons: MatchReasons): boolean =>
  reasons.includes("reference") ||
  reasons.includes("amount") ||
  (reasons.includes("supplier") && reasons.includes("date"));

// Strong enough to settle without asking, when it is the only one.
export const isStrong = ({ reasons, exact }: ReturnType<typeof matchPurchase>): boolean =>
  exact && (reasons.includes("reference") || reasons.includes("date"));

export const rankMatches = <T extends ReturnType<typeof matchPurchase>>(
  candidates: T[],
): (Omit<T, "exact"> & { certain: boolean })[] => {
  const proposed = candidates.filter(({ reasons }) => isCandidate(reasons));
  const strongCount = proposed.filter(isStrong).length;

  return proposed
    .map(({ exact, ...candidate }) => ({
      ...candidate,
      certain: strongCount === 1 && isStrong({ reasons: candidate.reasons, exact }),
    }))
    .toSorted((a, b) => b.reasons.length - a.reasons.length);
};

export const loadMatchContext = async ({
  tx,
  organizationId,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
}): Promise<MatchContext> => {
  const [{ baseCurrency }, currencies] = await Promise.all([
    getAccountingSetting({ tx, organizationId }),
    selectMany({
      tx,
      table: DbSchema.Core.Currencies.CurrenciesSchema,
      schema: RecordsSchema.Core.CurrenciesSchema.SelectCurrenciesSchema,
    }),
  ]);

  const baseDecimals = currencies.find(({ code }) => code === baseCurrency)?.decimals;

  return {
    baseCurrency,
    decimalsShifts: new Map(
      isNullish(baseDecimals)
        ? []
        : currencies.map(({ code, decimals }) => [code, baseDecimals - decimals]),
    ),
  };
};

// For each movement of money out which is not booked yet, the open purchases it could pay, the
// likeliest first. A movement without any candidate is left out.
export const matchPurchasesOfMovements = async ({
  tx,
  organizationId,
  movements,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
  movements: Movement[];
}): Promise<Map<Movement["id"], PurchaseMatch[]>> => {
  const payments = movements.filter(
    ({ status, amount }) => status === BankMovementStatus.UNRECONCILED && amount < 0n,
  );

  if (payments.length === 0) {
    return new Map();
  }

  const purchases = await listPurchases({ tx, organizationId, status: PurchaseStatus.OPEN });

  if (purchases.length === 0) {
    return new Map();
  }

  const [context, summaries] = await Promise.all([
    loadMatchContext({ tx, organizationId }),
    summarizePurchases({ tx, purchases }),
  ]);

  return new Map(
    payments.flatMap((movement) => {
      const matches = rankMatches(
        summaries.map(({ purchase, remaining }) => ({
          purchase,
          remaining,
          ...matchPurchase({ movement, purchase, remaining, context }),
        })),
      );

      return matches.length === 0 ? [] : [[movement.id, matches] as const];
    }),
  );
};
