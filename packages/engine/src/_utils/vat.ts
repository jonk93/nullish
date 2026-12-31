import { createTokenSchema, divideAndRoundToNearest } from "@usenullish/nullish-common";
import { RATE_DECIMALS, RATE_SCALE_IN_PERCENT } from "@usenullish/nullish-schema/db";

const RateSchema = createTokenSchema({ decimals: RATE_DECIMALS });

// A rate in percent parsed to an integer scaled with RATE_DECIMALS, e.g. 8.1 is 8100n.
export const parseRate = (rate: number): bigint => RateSchema.parse(`${rate}`);

export const isPre2024Rate = (startOn: Date): boolean => startOn.getTime() < Date.UTC(2024, 0, 1);

export const taxOnBase = ({ taxableBase, rate }: { taxableBase: bigint; rate: bigint }): bigint =>
  divideAndRoundToNearest({ value: taxableBase * rate, divisor: RATE_SCALE_IN_PERCENT });
