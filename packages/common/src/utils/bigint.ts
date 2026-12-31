/**
 * Rounds to the nearest whole unit. Exact ties round away from zero.
 * @example divideAndRoundToNearest({ value: 201n, divisor: 100n }) // 201/100 = 2.01 → 2n
 */
export const divideAndRoundToNearest = ({
  value,
  divisor,
}: {
  value: bigint;
  divisor: bigint;
}): bigint => {
  const half = (divisor < 0n ? -divisor : divisor) / 2n;
  return (value < 0n ? value - half : value + half) / divisor;
};

/**
 * Rounds up to the next whole unit whenever there's any remainder (ceiling division).
 * @example divideAndRoundUp({ value: 201n, divisor: 100n }) // 201/100 = 2.01 → 3n
 */
export const divideAndRoundUp = ({
  value,
  divisor,
}: {
  value: bigint;
  divisor: bigint;
}): bigint => {
  const quotient = value / divisor;
  const remainder = value % divisor;
  return remainder > 0n ? quotient + 1n : quotient;
};
