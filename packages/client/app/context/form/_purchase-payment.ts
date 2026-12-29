import { convertStringToUlps, isNullish, type Option } from "@usenullish/nullish-common";
import { EXCHANGE_RATE_PRECISION, EXCHANGE_RATE_DECIMALS } from "@usenullish/nullish-schema/db";
import { purchasePaymentTotals } from "@usenullish/nullish-schema/services";
import type { Api } from "@usenullish/nullish-schema/server";

type Purchase = Api["Purchases"]["Client"]["Purchase"];
type Movement = Api["BankMovements"]["Client"]["BankMovement"];

export type PaymentItem = {
  purchase: Pick<Purchase, "id" | "version" | "currency" | "amount" | "exchangeRate">;
  remaining: bigint;
};
export type PurchaseDifference = "correct" | "account" | "part";

// Preview and submit the same amounts. An empty FX or batch allocation never means "pay in full".
export const planPurchasePayment = ({
  movement,
  items,
  amounts,
  choice,
  exchangeRate,
  baseCurrency,
  decimalsOf,
}: {
  movement: Pick<Movement, "amount" | "currency">;
  items: PaymentItem[];
  amounts: Record<string, string>;
  choice: PurchaseDifference;
  exchangeRate: number;
  baseCurrency?: string;
  decimalsOf: (code: Option<string>) => Option<number>;
}) => {
  const base = decimalsOf(baseCurrency);
  const bank = decimalsOf(movement.currency);
  if (
    !items.length ||
    isNullish(base) ||
    isNullish(bank) ||
    !Number.isFinite(exchangeRate) ||
    exchangeRate <= 0 ||
    exchangeRate >= 10 ** (EXCHANGE_RATE_PRECISION - EXCHANGE_RATE_DECIMALS)
  )
    return;

  const paid = -movement.amount;
  const same = items.every(({ purchase }) => purchase.currency === movement.currency);
  const single = same && items.length === 1;
  const correct = single && choice === "correct" && paid !== items[0]?.remaining;
  const allocations = [];
  for (const { purchase, remaining } of items) {
    const decimals = decimalsOf(purchase.currency);
    if (isNullish(decimals)) return;
    const amount = single
      ? correct || (choice === "part" && paid < remaining)
        ? paid
        : remaining
      : convertStringToUlps({ amount: amounts[purchase.id] ?? "", decimals });
    if (typeof amount !== "bigint" || amount <= 0n || (!correct && amount > remaining)) return;
    allocations.push({
      purchaseId: purchase.id,
      version: purchase.version,
      amount,
      outstanding: correct ? 0n : remaining - amount,
      settled: purchase.amount - remaining,
      exchangeRate: purchase.exchangeRate,
      decimalsShift: base - decimals,
    });
  }
  const { difference, fx } = purchasePaymentTotals({
    paid,
    allocations,
    sameCurrency: same,
    exchangeRate,
    decimalsShift: base - bank,
  });

  return {
    purchases: allocations.map(({ purchaseId, version, amount }) =>
      correct ? { purchaseId, version, correct: true } : { purchaseId, version, amount },
    ),
    outstanding: allocations.map(({ outstanding }) => outstanding),
    exchangeRate,
    difference,
    fx,
  };
};

export type PurchasePayment = ReturnType<typeof planPurchasePayment>;
