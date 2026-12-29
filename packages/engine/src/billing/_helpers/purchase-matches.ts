import { type Tx, selectMany } from "@usenullish/nullish-db";
import { isNullish, nonNullish } from "@usenullish/nullish-common";
import {
  BankMovementStatus,
  DbSchema,
  EVM_ADDRESS,
  PurchaseStatus,
} from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { type Services, toBaseAmount } from "@usenullish/nullish-schema/services";
import { and, asc, count, desc, eq, gt, gte, inArray, lt } from "drizzle-orm";
import { EngineError } from "../../errors";
import { walletCounterparties } from "../../banking/_helpers/wallet-movements";
import { getAccountingSetting } from "../../core/_helpers/accounting-settings";
import { listWallets } from "../../core/_helpers/bank-relations";
import { isUniqueOpenBalance, openPurchaseBalances, settledAmount } from "./purchases";

type Purchase = Records["Billing"]["Purchases"]["Select"];
type Movement = Records["Banking"]["Movements"]["Select"];
type PurchaseMatch = Services["Purchases"]["Match"];
type MovementMatch = Services["Purchases"]["MovementMatch"];
type MatchReasons = PurchaseMatch["reasons"];
type OrganizationArgs = { tx: Tx; organizationId: Purchase["organizationId"] };

const movementsTable = DbSchema.Banking.Movements.MovementsSchema;

const purchasePayments = async ({
  tx,
  organizationId,
  movements,
}: OrganizationArgs & { movements: Movement[] }): Promise<Movement[]> => {
  const payments = movements.filter(
    ({ status, amount }) => status === BankMovementStatus.UNRECONCILED && amount < 0n,
  );

  if (!payments.some(({ walletEvent }) => nonNullish(walletEvent))) return payments;

  const wallets = await listWallets({ tx, organizationId });
  const byId = new Map(wallets.map((wallet) => [wallet.id, wallet]));
  const counterparty = walletCounterparties(wallets);
  return payments.filter(({ walletEvent, counterpartyName, bankRelationId }) => {
    if (isNullish(walletEvent)) return true;
    const wallet = byId.get(bankRelationId);
    if (walletEvent !== "transfer" || wallet?.walletSavings || isNullish(counterpartyName))
      return false;
    const { savings, owned } = counterparty({
      chainId: wallet?.walletChainId ?? null,
      address: counterpartyName,
    });
    return !savings && isNullish(owned);
  });
};

export const assertPurchasePayment = async ({
  tx,
  movement,
}: {
  tx: Tx;
  movement: Movement;
}): Promise<void> => {
  const payments = await purchasePayments({
    tx,
    organizationId: movement.organizationId,
    movements: [movement],
  });
  if (!payments.length) {
    throw new EngineError(
      "Only an unreconciled outgoing payment to a supplier can settle purchases",
    );
  }
};

const DAY = 24 * 60 * 60 * 1000;
// A card books a purchase a few days later, and the day before in another time zone.
const PAID_DAYS_BEFORE = 1;
const PAID_DAYS_AFTER = 10;
// An invoice is rarely paid long after it was due.
const DUE_DAYS_AFTER = 60;
// Between two currencies the bank applies its own rate and fee: about the same is close enough.
const ABOUT_PERCENT = 3n;
// How far before its date the payment of a purchase is looked for, e.g. a deposit.
const MOVEMENTS_DAYS_BEFORE = 90;

const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

// A card statement shortens and decorates the name of a merchant: one word in common, of at least
// four letters, is enough to recognize it.
const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9äöüéèàç]+/)
    .filter((word) => word.length >= 4);

type MatchContext = {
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

const matchReference = ({
  movement,
  purchase,
}: {
  movement: Movement;
  purchase: Purchase;
}): "exact" | "partial" | undefined => {
  const { paymentReference } = purchase;
  if (isNullish(paymentReference)) return;

  if (EVM_ADDRESS.test(paymentReference)) {
    return movement.walletEvent === "transfer" &&
      movement.counterpartyName?.toLowerCase() === paymentReference.toLowerCase()
      ? "exact"
      : undefined;
  }

  const reference = normalize(paymentReference);
  if (reference.length < 6) return;
  const structured = [
    movement.creditorReference,
    movement.counterpartyIban,
    movement.bankReference,
  ];
  if (structured.some((text) => nonNullish(text) && normalize(text) === reference)) return "exact";

  const freeText = [movement.communication, movement.description];
  if (freeText.some((text) => nonNullish(text) && normalize(text).includes(reference)))
    return "partial";
};

// Why a movement could be the payment of a purchase, and whether its amount is the exact one.
const matchPurchase = ({
  movement,
  purchase,
  remaining,
  context,
}: {
  movement: Movement;
  purchase: Purchase;
  remaining: bigint;
  context: MatchContext;
}): { reasons: MatchReasons; exact: boolean; strong: boolean } => {
  const reasons: MatchReasons = [];

  const reference = matchReference({ movement, purchase });
  if (reference) {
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

  const exact = amount === "exact";
  const compatible =
    isNullish(movement.creditorReference) ||
    (nonNullish(purchase.paymentReference) &&
      normalize(movement.creditorReference) === normalize(purchase.paymentReference));
  const strong =
    exact &&
    compatible &&
    (reference === "exact" || (isNullish(purchase.paymentReference) && reasons.includes("date")));
  return { reasons, exact, strong };
};

// Worth proposing: its reference or its amount matches, or it is the supplier around that date,
// e.g. a restaurant bill paid with a tip.
const isCandidate = (reasons: MatchReasons): boolean =>
  reasons.includes("reference") ||
  reasons.includes("amount") ||
  (reasons.includes("supplier") && reasons.includes("date"));

const rankMatches = <T extends ReturnType<typeof matchPurchase>>({
  candidates,
  uniqueAmount,
}: {
  candidates: T[];
  uniqueAmount: boolean;
}): (Omit<T, "exact" | "strong"> & { certain: boolean })[] => {
  const proposed = candidates.filter(({ reasons }) => isCandidate(reasons));
  const references = proposed.filter(({ reasons }) => reasons.includes("reference"));
  const unique = uniqueAmount && proposed.filter(({ exact }) => exact).length === 1;

  return proposed
    .map(({ exact: _exact, strong, ...candidate }) => ({
      ...candidate,
      certain:
        unique &&
        strong &&
        (references.length === 0 ||
          (references.length === 1 && candidate.reasons.includes("reference"))),
    }))
    .toSorted(
      (a, b) =>
        Number(b.reasons.includes("reference")) - Number(a.reasons.includes("reference")) ||
        Number(b.certain) - Number(a.certain) ||
        b.reasons.length - a.reasons.length,
    );
};

const loadMatchContext = async ({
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

const outflows = (organizationId: Purchase["organizationId"]) =>
  and(
    eq(movementsTable.organizationId, organizationId),
    eq(movementsTable.status, BankMovementStatus.UNRECONCILED),
    lt(movementsTable.amount, 0n),
  );

// Check beyond the current page, including movements of other cards and bank accounts.
const duplicatePayments = async ({
  tx,
  organizationId,
  payments,
}: OrganizationArgs & { payments: Movement[] }) => {
  const { currency, amount } = movementsTable;
  const rows = await tx
    .select({ currency, amount })
    .from(movementsTable)
    .where(
      and(
        outflows(organizationId),
        inArray(
          amount,
          payments.map((movement) => movement.amount),
        ),
      ),
    )
    .groupBy(currency, amount)
    .having(gt(count(), 1));
  return new Set(rows.map(paymentKey));
};

const paymentKey = ({ currency, amount }: Pick<Movement, "currency" | "amount">) =>
  `${currency}/${amount}`;

export const matchPurchasesOfMovements = async ({
  movements,
  ...args
}: OrganizationArgs & { movements: Movement[] }): Promise<Map<Movement["id"], PurchaseMatch[]>> => {
  const payments = await purchasePayments({ ...args, movements });
  if (payments.length === 0) return new Map();

  const balances = await openPurchaseBalances(args);
  if (balances.length === 0) return new Map();

  const [context, duplicates] = await Promise.all([
    loadMatchContext(args),
    duplicatePayments({ ...args, payments }),
  ]);

  return new Map(
    payments.flatMap((movement) => {
      const matches = rankMatches({
        uniqueAmount: !duplicates.has(paymentKey(movement)),
        candidates: balances.map(({ purchase, remaining }) => ({
          purchase,
          remaining,
          ...matchPurchase({ movement, purchase, remaining, context }),
        })),
      });
      return matches.length === 0 ? [] : [[movement.id, matches] as const];
    }),
  );
};

export const matchMovementsOfPurchase = async ({
  tx,
  purchase,
}: {
  tx: Tx;
  purchase: Purchase;
}): Promise<MovementMatch[]> => {
  if (purchase.status !== PurchaseStatus.OPEN) return [];
  const { organizationId } = purchase;
  const remaining = purchase.amount - (await settledAmount({ tx, purchaseId: purchase.id }));
  if (remaining <= 0n) return [];
  const [context, uniqueAmount, movements] = await Promise.all([
    loadMatchContext({ tx, organizationId }),
    isUniqueOpenBalance({ tx, purchase, remaining }),
    selectMany({
      tx,
      table: movementsTable,
      schema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
      // A book with years of unreconciled history is not read in full for one purchase. No cap
      // on their number: the right payment can be older than hundreds of later ones.
      where: and(
        outflows(organizationId),
        gte(
          movementsTable.bookedOn,
          new Date(purchase.issuedOn.getTime() - MOVEMENTS_DAYS_BEFORE * DAY),
        ),
      ),
      orderBy: [desc(movementsTable.bookedOn), asc(movementsTable.id)],
    }),
  ]);

  const payments = await purchasePayments({ tx, organizationId, movements });
  return rankMatches({
    uniqueAmount,
    candidates: payments.map((movement) => ({
      movement,
      ...matchPurchase({ movement, purchase, remaining, context }),
    })),
  });
};
