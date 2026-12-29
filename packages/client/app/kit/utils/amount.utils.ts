import { isNullish, type Option } from "@usenullish/nullish-common";

export const amountStep = (decimals: Option<number>): number | "any" =>
  isNullish(decimals) ? "any" : 10 ** -decimals;

// An amount in the smallest unit of its currency as the text of a number input, e.g. 9050 → "90.50".
export const amountToInput = ({
  amount,
  decimals,
}: {
  amount: bigint;
  decimals: number;
}): string => {
  if (decimals === 0) {
    return `${amount}`;
  }

  const divisor = 10n ** BigInt(decimals);

  return `${amount / divisor}.${`${amount % divisor}`.padStart(decimals, "0")}`;
};
