import {
  assertNonNullish,
  createTokenSchema,
  divideAndRoundToNearest,
  divideAndRoundUp,
  isNullish,
  type Nullable,
} from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import {
  INVOICE_CHARGE_LINE_TYPES,
  InvoiceLineType,
  QUANTITY_DECIMALS,
  RATE_SCALE_IN_PERCENT,
} from "@usenullish/nullish-schema/db";
import { parseRate } from "../../_utils/vat";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type VatRate = Records["Core"]["VatRates"]["Select"];
type Line = Records["Billing"]["Lines"]["Select"];
type Lines = Line[];

export interface LinesTotal {
  total: bigint;
  roundingDifference: bigint;
  items: bigint;
  discounts: bigint;
  linesSum: bigint;
}

const QUANTITY_SCALE = 10n ** BigInt(QUANTITY_DECIMALS);

const quantitySchema = createTokenSchema({ decimals: QUANTITY_DECIMALS });

export const computeLinesTotal = ({ lines }: { lines: Lines }): LinesTotal => {
  const sumLines = (lines: Lines): bigint =>
    lines.reduce(
      (sum, line) => sum + quantitySchema.parse(`${line.quantity}`) * line.unitPrice,
      0n,
    );

  const items = sumLines(lines.filter(({ type }) => type === InvoiceLineType.ITEM));
  const discounts = sumLines(lines.filter(({ type }) => type === InvoiceLineType.DISCOUNT));

  const total = divideAndRoundToNearest({
    value: items - discounts,
    divisor: QUANTITY_SCALE,
  });

  const linesSum = lines.reduce((sum, line) => sum + computeLineAmount({ line }), 0n);

  return {
    total,
    roundingDifference: total - linesSum,
    items,
    discounts,
    linesSum,
  };
};

export const computeLineAmount = ({ line }: { line: Line }): bigint => {
  const computeItemAmount = ({ quantity, unitPrice }: Line): bigint => {
    const parsedQuantity = quantitySchema.parse(`${quantity}`);

    // Per-line amounts are truncated (not rounded) deliberately: rounding
    // each line individually would drift from the true total. The gap is
    // corrected once, at the total level, via roundingDifference below.
    return (parsedQuantity * unitPrice) / QUANTITY_SCALE;
  };

  const computeDiscountAmount = ({ quantity, unitPrice }: Line): bigint => {
    const parsedQuantity = quantitySchema.parse(`${quantity}`);
    return divideAndRoundUp({
      value: parsedQuantity * unitPrice,
      divisor: QUANTITY_SCALE,
    });
  };

  const computeSetOffAmount = ({ quantity, unitPrice }: Line): bigint =>
    divideAndRoundToNearest({
      value: quantitySchema.parse(`${quantity}`) * unitPrice,
      divisor: QUANTITY_SCALE,
    });

  switch (line.type) {
    case InvoiceLineType.ITEM:
      return computeItemAmount(line);
    case InvoiceLineType.DISCOUNT:
      return -1n * computeDiscountAmount(line);
    case InvoiceLineType.SETOFF:
      return -1n * computeSetOffAmount(line);
  }
};

export const computeVat = ({ amount, rate }: { amount: bigint; rate: number }): bigint =>
  divideAndRoundToNearest({
    value: amount * parseRate(rate),
    divisor: RATE_SCALE_IN_PERCENT,
  });

/**
 * Splits an amount along weights, e.g. a payment along the shares of an invoice. Each part is the
 * difference of two rounded running totals, so the parts always add up to the amount.
 */
export const allocate = ({ amount, weights }: { amount: bigint; weights: bigint[] }): bigint[] => {
  const total = weights.reduce((sum, weight) => sum + weight, 0n);

  if (total === 0n) {
    return weights.map((_, index) => (index === 0 ? amount : 0n));
  }

  let weight = 0n;
  let allocated = 0n;

  return weights.map((value) => {
    weight += value;

    const running = divideAndRoundToNearest({ value: amount * weight, divisor: total });
    const part = running - allocated;
    allocated = running;

    return part;
  });
};

// The part of an invoice charged at one VAT rate: its lines, by the account they are booked on, and what
// they add up to.
export interface InvoiceShare {
  // The VAT rate of the lines, their own or the one of the invoice. Null: charged without VAT.
  vatRateId: Nullable<VatRate["id"]>;
  // Null: the income account of the invoice.
  accounts: { accountId: Line["accountId"]; amount: bigint }[];
  roundingDifference: bigint;
  subtotal: bigint;
  // The VAT the client is charged, not the net-rate VAT owed to the tax administration.
  vat: bigint;
  total: bigint;
  // The part of the set-offs settling this share.
  setOff: bigint;
}

export interface InvoiceBreakdown {
  shares: InvoiceShare[];
  setOffs: (Pick<Line, "accountId" | "description"> & { amount: bigint })[];
  totals: {
    roundingDifference: bigint;
    subtotal: bigint;
    vat: bigint;
    total: bigint;
    setOff: bigint;
    // What remains to pay once the set-offs are deducted.
    payable: bigint;
  };
}

/**
 * What an invoice is made of: one share per VAT rate, each with its own turnover and VAT, then the set-offs,
 * which settle the total after VAT and are spread over the shares.
 */
export const computeInvoiceBreakdown = ({
  invoice,
  lines,
  rates,
}: {
  invoice: Pick<Invoice, "vatRateId">;
  lines: Lines;
  rates: Map<VatRate["id"], Pick<VatRate, "rate">>;
}): InvoiceBreakdown => {
  const sum = (values: bigint[]): bigint => values.reduce((total, value) => total + value, 0n);

  const chargeLines = lines.filter(({ type }) => INVOICE_CHARGE_LINE_TYPES.includes(type));

  const setOffs = lines
    .filter(({ type }) => type === InvoiceLineType.SETOFF)
    .map((line) => ({
      accountId: line.accountId,
      description: line.description,
      amount: -1n * computeLineAmount({ line }),
    }));

  // An invoice without lines yet is one empty share at its own rate
  const vatRateIds = [
    ...new Set([
      ...(chargeLines.length === 0 ? [invoice.vatRateId] : []),
      ...chargeLines.map(({ vatRateId }) => vatRateId ?? invoice.vatRateId),
    ]),
  ];

  const sharesWithoutSetOff = vatRateIds.map((vatRateId): Omit<InvoiceShare, "setOff"> => {
    const shareLines = chargeLines.filter(
      (line) => (line.vatRateId ?? invoice.vatRateId) === vatRateId,
    );

    const { total: subtotal, roundingDifference } = computeLinesTotal({ lines: shareLines });

    const accountIds = [...new Set(shareLines.map(({ accountId }) => accountId))];

    const rate = isNullish(vatRateId) ? undefined : rates.get(vatRateId);

    if (!isNullish(vatRateId)) {
      assertNonNullish(rate, `VAT rate ${vatRateId} of the invoice is not loaded`);
    }

    const vat = isNullish(rate) ? 0n : computeVat({ amount: subtotal, rate: rate.rate });

    return {
      vatRateId,
      accounts: accountIds.map((accountId) => ({
        accountId,
        amount: sum(
          shareLines
            .filter((line) => line.accountId === accountId)
            .map((line) => computeLineAmount({ line })),
        ),
      })),
      roundingDifference,
      subtotal,
      vat,
      total: subtotal + vat,
    };
  });

  const total = sum(sharesWithoutSetOff.map(({ total }) => total));
  const setOff = sum(setOffs.map(({ amount }) => amount));

  const shareSetOffs = allocate({
    amount: setOff,
    weights: sharesWithoutSetOff.map(({ total }) => total),
  });

  return {
    shares: sharesWithoutSetOff.map((share, index) => ({
      ...share,
      setOff: shareSetOffs[index] ?? 0n,
    })),
    setOffs,
    totals: {
      roundingDifference: sum(sharesWithoutSetOff.map((share) => share.roundingDifference)),
      subtotal: sum(sharesWithoutSetOff.map(({ subtotal }) => subtotal)),
      vat: sum(sharesWithoutSetOff.map(({ vat }) => vat)),
      total,
      setOff,
      payable: total - setOff,
    },
  };
};
