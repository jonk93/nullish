import type { Option } from "../option";
import { convertUlpsToString } from "../utils/token";
import { NumericStringSchema } from "./_numeric";

// Tokens pegged to a franc or a dollar are read like money, in cents, whatever their precision.
const CENT_TOKENS: ReadonlySet<string> = new Set(["ZCHF"]);
const CENT_FRACTION_DIGITS = 2;

export const formatAmount = ({
  locale,
  amount,
  currency: { code, decimals, iso },
}: {
  locale: string;
  amount: bigint;
  currency: { code: string; decimals: number; iso: boolean };
}): Option<string> => {
  const { success, data: value } = NumericStringSchema.safeParse(
    convertUlpsToString({ ulps: amount, decimals }),
  );

  if (!success) {
    return undefined;
  }

  // Intl only formats the ISO 4217 currencies
  if (!iso) {
    const cents = CENT_TOKENS.has(code);
    const parsedValue = new Intl.NumberFormat(locale, {
      minimumFractionDigits: cents ? CENT_FRACTION_DIGITS : 0,
      maximumFractionDigits: cents ? CENT_FRACTION_DIGITS : decimals,
    }).format(value);

    return `${parsedValue} ${code}`;
  }

  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: code,
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(value);
};
