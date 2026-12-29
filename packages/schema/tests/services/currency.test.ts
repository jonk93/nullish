import { describe, expect, test } from "bun:test";
import {
  commonPaymentRate,
  purchasePaymentTotals,
  toBaseAmount,
} from "../../src/services/currency";

describe("purchase payments", () => {
  test("each instalment clears the cumulative book value, including fractional cents", () => {
    for (const terms of [
      { exchangeRate: 0.93, decimalsShift: 0 },
      { exchangeRate: 0.0055, decimalsShift: 2 },
      { exchangeRate: 1, decimalsShift: -16 },
    ]) {
      let settled = 0n;
      let cleared = 0n;
      for (const amount of [5005n, 5005n, 1n, 7n, 5000000000000000n, 9999999999999999999n]) {
        const {
          difference,
          fx,
          adjustments: [adjustment],
        } = purchasePaymentTotals({
          paid: amount,
          ...terms,
          sameCurrency: true,
          allocations: [{ amount, settled, ...terms }],
        });
        expect(difference).toBe(0n);
        expect(adjustment).toBe(-fx);
        settled += amount;
        cleared += toBaseAmount({ amount, ...terms }) + (adjustment ?? 0n);
        expect(cleared).toBe(toBaseAmount({ amount: settled, ...terms }));
      }
    }
  });

  test("a fee or discount is valued separately from the currency gain or loss", () => {
    const payment = {
      sameCurrency: true,
      exchangeRate: 0.95,
      decimalsShift: 0,
      allocations: [{ amount: 10000n, settled: 0n, exchangeRate: 0.9, decimalsShift: 0 }],
    };
    expect(purchasePaymentTotals({ ...payment, paid: 10100n })).toMatchObject({
      difference: 100n,
      fx: 500n,
    });
    expect(purchasePaymentTotals({ ...payment, paid: 9900n })).toMatchObject({
      difference: -100n,
      fx: 500n,
    });
    expect(purchasePaymentTotals({ ...payment, paid: 10000n, exchangeRate: 0.85 })).toMatchObject({
      difference: 0n,
      fx: -500n,
    });
  });

  test("the payment rate and result are invariant under batch reordering", () => {
    const currency = "EUR";
    for (const rates of [
      [0.9, 1],
      [1, 0.9],
    ]) {
      const items = rates.map((exchangeRate) => ({ purchase: { currency, exchangeRate } }));
      expect(commonPaymentRate({ items, currency })).toBeUndefined();
      const allocations = rates.map((exchangeRate) => ({
        amount: 10000n,
        settled: 0n,
        exchangeRate,
        decimalsShift: 0,
      }));
      expect(
        purchasePaymentTotals({
          paid: 20000n,
          exchangeRate: 0.95,
          decimalsShift: 0,
          sameCurrency: true,
          allocations,
        }),
      ).toMatchObject({ difference: 0n, fx: 0n });
    }
  });
});
