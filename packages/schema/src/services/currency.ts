import { createTokenSchema, divideAndRoundToNearest } from "@usenullish/nullish-common";
import { EXCHANGE_RATE_DECIMALS } from "../db/constants/currencies";

export const toBaseAmount = ({
  amount,
  exchangeRate,
  decimalsShift,
}: {
  amount: bigint;
  exchangeRate: number;
  decimalsShift: number;
}): bigint => {
  const EXCHANGE_RATE_SCALE = 10n ** BigInt(EXCHANGE_RATE_DECIMALS);

  const value = amount * scaleExchangeRate(exchangeRate);

  if (decimalsShift < 0) {
    return divideAndRoundToNearest({
      value,
      divisor: EXCHANGE_RATE_SCALE * 10n ** BigInt(-decimalsShift),
    });
  }

  return divideAndRoundToNearest({
    value: value * 10n ** BigInt(decimalsShift),
    divisor: EXCHANGE_RATE_SCALE,
  });
};

const scaleExchangeRate = (rate: number): bigint => {
  const exchangeRateSchema = createTokenSchema({
    decimals: EXCHANGE_RATE_DECIMALS,
  });
  return exchangeRateSchema.parse(rate.toFixed(EXCHANGE_RATE_DECIMALS));
};

// Rounded half away from zero like ROUND in the balance trigger, which toBaseAmount only does for
// positive amounts: -94000.67 is -94001, where toBaseAmount gives -94000.
export const toSignedBaseAmount = ({
  amount,
  ...rest
}: Parameters<typeof toBaseAmount>[0]): bigint => {
  if (amount < 0n) {
    return -toBaseAmount({ amount: -amount, ...rest });
  }

  return toBaseAmount({ amount, ...rest });
};

type Valuation = Pick<Parameters<typeof toBaseAmount>[0], "exchangeRate" | "decimalsShift">;
type Allocation = Valuation & { amount: bigint; settled: bigint };

// A document rate can stand in for a missing payment rate only when all documents agree.
export const commonPaymentRate = ({
  items,
  currency,
}: {
  items: { purchase: { currency: string; exchangeRate: number } }[];
  currency: string;
}) => {
  const rate = items[0]?.purchase.exchangeRate;
  return items.every(
    ({ purchase }) => purchase.currency === currency && purchase.exchangeRate === rate,
  )
    ? rate
    : undefined;
};

// Used by both the preview and the final journal. A same-currency difference is in
// payment units. FX and rounding adjustments are in base units. Positive means cost.
export const purchasePaymentTotals = ({
  paid,
  allocations,
  sameCurrency,
  ...valuation
}: Valuation & { paid: bigint; allocations: Allocation[]; sameCurrency: boolean }) => {
  let difference = sameCurrency ? paid : 0n;
  let fx = toBaseAmount({ amount: paid, ...valuation });
  const adjustments = allocations.map(({ amount, settled, ...terms }) => {
    // The sum of rounded instalments must equal the original rounded booking.
    const cleared =
      toBaseAmount({ amount: settled + amount, ...terms }) -
      toBaseAmount({ amount: settled, ...terms });
    if (sameCurrency) difference -= amount;
    fx -= cleared;
    return cleared - toBaseAmount({ amount, ...terms });
  });
  fx -= toSignedBaseAmount({ amount: difference, ...valuation });
  return { difference, fx, adjustments };
};
