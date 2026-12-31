import { describe, expect, test } from "bun:test";
import { InvoiceLineType } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import {
  allocate,
  computeInvoiceBreakdown,
  computeLineAmount,
  computeLinesTotal,
  computeVat,
} from "../../../src/billing/_helpers/invoice-amounts";

type Line = Records["Billing"]["Lines"]["Select"];

const line = ({
  type = InvoiceLineType.ITEM,
  quantity = 1,
  unitPrice = 1000n,
  vatRateId = null,
  accountId = null,
}: {
  type?: InvoiceLineType;
  quantity?: number;
  unitPrice?: bigint;
  vatRateId?: string | null;
  accountId?: string | null;
}): Line => ({
  id: "11111111-1111-4111-8111-111111111111",
  type,
  description: "Line",
  quantity,
  unitPrice,
  vatRateId,
  setOffPostingId: null,
  accountId,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  version: 1,
});

describe("computeLinesTotal", () => {
  test("sums the item lines", () => {
    const { total, roundingDifference } = computeLinesTotal({
      lines: [line({ unitPrice: 1000n }), line({ quantity: 2, unitPrice: 250n })],
    });

    expect(total).toBe(1500n);
    expect(roundingDifference).toBe(0n);
  });

  test("subtracts the discount lines", () => {
    const { total } = computeLinesTotal({
      lines: [
        line({ unitPrice: 1000n }),
        line({ type: InvoiceLineType.DISCOUNT, unitPrice: 100n }),
      ],
    });

    expect(total).toBe(900n);
  });

  test("rounds the total and keeps the truncated lines difference apart", () => {
    const { total, roundingDifference, linesSum } = computeLinesTotal({
      lines: [line({ quantity: 1.5, unitPrice: 333n })],
    });

    expect(total).toBe(500n);
    expect(linesSum).toBe(499n);
    expect(roundingDifference).toBe(1n);
  });

  test("returns a negative total when the discounts exceed the items", () => {
    const { total } = computeLinesTotal({
      lines: [
        line({ unitPrice: 500n }),
        line({ type: InvoiceLineType.DISCOUNT, unitPrice: 1000n }),
      ],
    });

    expect(total).toBe(-500n);
  });

  test("returns zero without lines", () => {
    const { total, roundingDifference } = computeLinesTotal({ lines: [] });

    expect(total).toBe(0n);
    expect(roundingDifference).toBe(0n);
  });
});

describe("computeLineAmount", () => {
  test("multiplies the quantity by the unit price of an item", () => {
    expect(computeLineAmount({ line: line({ quantity: 2, unitPrice: 250n }) })).toBe(500n);
  });

  test("truncates the amount of an item", () => {
    expect(computeLineAmount({ line: line({ quantity: 1.5, unitPrice: 333n }) })).toBe(499n);
  });

  test("returns a negative amount rounded up for a discount", () => {
    expect(
      computeLineAmount({
        line: line({ type: InvoiceLineType.DISCOUNT, quantity: 1.5, unitPrice: 333n }),
      }),
    ).toBe(-500n);
  });
});

describe("computeVat", () => {
  test("applies the rate in percent and rounds to the nearest unit", () => {
    expect(computeVat({ amount: 20500n, rate: 8.1 })).toBe(1661n);
  });

  test("returns zero for a zero amount", () => {
    expect(computeVat({ amount: 0n, rate: 8.1 })).toBe(0n);
  });
});

describe("computeLineAmount", () => {
  test("a set-off is deducted, rounded to the nearest", () => {
    expect(
      computeLineAmount({
        line: line({ type: InvoiceLineType.SETOFF, quantity: 1.5, unitPrice: 333n }),
      }),
    ).toBe(-500n);
  });
});

describe("allocate", () => {
  test("splits an amount along the weights", () => {
    expect(allocate({ amount: 100n, weights: [1n, 1n, 2n] })).toEqual([25n, 25n, 50n]);
  });

  test("the parts always add up to the amount", () => {
    const parts = allocate({ amount: 100n, weights: [1n, 1n, 1n] });

    expect(parts.reduce((sum, part) => sum + part, 0n)).toBe(100n);
  });

  test("gives everything to each weight when the amount is their total", () => {
    expect(allocate({ amount: 1299n, weights: [881n, 418n] })).toEqual([881n, 418n]);
  });

  test("without weights the amount goes to the first part", () => {
    expect(allocate({ amount: 100n, weights: [0n, 0n] })).toEqual([100n, 0n]);
  });
});

describe("computeInvoiceBreakdown", () => {
  const STANDARD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const REDUCED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ACCOUNT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  const rates = new Map([
    [STANDARD, { rate: 8.1 }],
    [REDUCED, { rate: 2.6 }],
  ]);

  test("an invoice without VAT is a single share", () => {
    const { shares, totals } = computeInvoiceBreakdown({
      invoice: { vatRateId: null },
      lines: [line({ unitPrice: 1000n }), line({ unitPrice: 500n })],
      rates,
    });

    expect(shares).toEqual([
      {
        vatRateId: null,
        accounts: [{ accountId: null, amount: 1500n }],
        roundingDifference: 0n,
        subtotal: 1500n,
        vat: 0n,
        total: 1500n,
        setOff: 0n,
      },
    ]);
    expect(totals).toEqual({
      roundingDifference: 0n,
      subtotal: 1500n,
      vat: 0n,
      total: 1500n,
      setOff: 0n,
      payable: 1500n,
    });
  });

  test("the lines follow the rate of the invoice unless they have their own", () => {
    const { shares, totals } = computeInvoiceBreakdown({
      invoice: { vatRateId: STANDARD },
      lines: [
        line({ unitPrice: 100_000n }),
        line({ unitPrice: 50_000n, vatRateId: REDUCED }),
        line({ unitPrice: 10_000n, vatRateId: STANDARD }),
      ],
      rates,
    });

    expect(
      shares.map(({ vatRateId, subtotal, vat, total }) => [vatRateId, subtotal, vat, total]),
    ).toEqual([
      [STANDARD, 110_000n, 8_910n, 118_910n],
      [REDUCED, 50_000n, 1_300n, 51_300n],
    ]);
    expect(totals.vat).toBe(10_210n);
    expect(totals.total).toBe(170_210n);
  });

  test("a discount lowers the share of its own rate", () => {
    const { shares } = computeInvoiceBreakdown({
      invoice: { vatRateId: STANDARD },
      lines: [
        line({ unitPrice: 100_000n }),
        line({ unitPrice: 50_000n, vatRateId: REDUCED }),
        line({ type: InvoiceLineType.DISCOUNT, unitPrice: 10_000n, vatRateId: REDUCED }),
      ],
      rates,
    });

    expect(shares.map(({ subtotal, vat }) => [subtotal, vat])).toEqual([
      [100_000n, 8_100n],
      [40_000n, 1_040n],
    ]);
  });

  test("the lines of a share are grouped by their account", () => {
    const { shares } = computeInvoiceBreakdown({
      invoice: { vatRateId: STANDARD },
      lines: [
        line({ unitPrice: 1000n }),
        line({ unitPrice: 300n, accountId: ACCOUNT }),
        line({ unitPrice: 200n, accountId: ACCOUNT }),
      ],
      rates,
    });

    expect(shares[0]?.accounts).toEqual([
      { accountId: null, amount: 1000n },
      { accountId: ACCOUNT, amount: 500n },
    ]);
  });

  test("the set-offs settle the total after VAT and leave the turnover and the VAT alone", () => {
    const { shares, setOffs, totals } = computeInvoiceBreakdown({
      invoice: { vatRateId: STANDARD },
      lines: [
        line({ unitPrice: 200_000n }),
        line({ type: InvoiceLineType.SETOFF, unitPrice: 25_000n, accountId: ACCOUNT }),
        line({ type: InvoiceLineType.SETOFF, unitPrice: 10_000n, accountId: ACCOUNT }),
      ],
      rates,
    });

    expect(totals).toEqual({
      roundingDifference: 0n,
      subtotal: 200_000n,
      vat: 16_200n,
      total: 216_200n,
      setOff: 35_000n,
      payable: 181_200n,
    });
    expect(setOffs).toEqual([
      { accountId: ACCOUNT, setOffPostingId: null, description: "Line", amount: 25_000n },
      { accountId: ACCOUNT, setOffPostingId: null, description: "Line", amount: 10_000n },
    ]);
    expect(shares[0]?.setOff).toBe(35_000n);
  });

  test("the set-offs are spread over the shares along their totals", () => {
    const { shares } = computeInvoiceBreakdown({
      invoice: { vatRateId: STANDARD },
      lines: [
        line({ unitPrice: 100_000n }),
        line({ unitPrice: 50_000n, vatRateId: REDUCED }),
        line({ type: InvoiceLineType.SETOFF, unitPrice: 15_940n, accountId: ACCOUNT }),
      ],
      rates,
    });

    // 108'100 and 51'300 of 159'400: a tenth of each
    expect(shares.map(({ setOff }) => setOff)).toEqual([10_810n, 5_130n]);
  });
});
