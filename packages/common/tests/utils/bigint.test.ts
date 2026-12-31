import { expect, test } from "bun:test";
import { divideAndRoundToNearest } from "../../src/utils/bigint";

test.each([
  [0n, 10n, 0n],
  [4n, 10n, 0n],
  [5n, 10n, 1n],
  [9n, 10n, 1n],
  [12n, 5n, 2n],
  [13n, 5n, 3n],
  [35_010n * 62n, 1000n, 2171n],
])("rounds %s divided by %s symmetrically to %s", (value, divisor, expected) => {
  expect(divideAndRoundToNearest({ value, divisor })).toBe(expected);
  expect(divideAndRoundToNearest({ value: -value, divisor })).toBe(-expected);
  expect(divideAndRoundToNearest({ value, divisor: -divisor })).toBe(-expected);
});
