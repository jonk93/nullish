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

const scaledAmount = (line: Line) => quantitySchema.parse(`${line.quantity}`) * line.unitPrice;

// Truncate charge lines and correct the difference once per tax rate.
// A set-off represents a separate cash-equivalent amount, rounded on its own.
const lineAmount = ({ type, value }: { type: InvoiceLineType; value: bigint }) => {
  switch (type) {
    case InvoiceLineType.ITEM:
      return value / QUANTITY_SCALE;
    case InvoiceLineType.DISCOUNT:
      return -divideAndRoundUp({ value, divisor: QUANTITY_SCALE });
    case InvoiceLineType.SETOFF:
      return -divideAndRoundToNearest({ value, divisor: QUANTITY_SCALE });
  }
};

export const computeLineAmount = ({ line }: { line: Line }): bigint =>
  lineAmount({ type: line.type, value: scaledAmount(line) });

const chargeTotals = (lines: Lines) => {
  const accounts = new Map<Line["accountId"], bigint>();
  let items = 0n,
    discounts = 0n,
    linesSum = 0n;
  for (const line of lines) {
    if (line.type === InvoiceLineType.SETOFF) continue;
    const value = scaledAmount(line);
    if (line.type === InvoiceLineType.ITEM) items += value;
    else discounts += value;
    const amount = lineAmount({ type: line.type, value });
    linesSum += amount;
    accounts.set(line.accountId, (accounts.get(line.accountId) ?? 0n) + amount);
  }
  const total = divideAndRoundToNearest({ value: items - discounts, divisor: QUANTITY_SCALE });
  return {
    accounts,
    totals: { total, roundingDifference: total - linesSum, items, discounts, linesSum },
  };
};

export const computeLinesTotal = ({ lines }: { lines: Lines }): LinesTotal =>
  chargeTotals(lines).totals;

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
  setOffs: (Pick<Line, "accountId" | "description" | "setOffPostingId"> & { amount: bigint })[];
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

  const setOffs: InvoiceBreakdown["setOffs"] = [];
  const charges = new Map<Line["vatRateId"], Lines>();
  for (const line of lines) {
    if (line.type === InvoiceLineType.SETOFF) {
      const { accountId, description, setOffPostingId } = line;
      setOffs.push({
        accountId,
        description,
        setOffPostingId,
        amount: -computeLineAmount({ line }),
      });
      continue;
    }
    const id = line.vatRateId ?? invoice.vatRateId;
    const group = charges.get(id);
    if (group) group.push(line);
    else charges.set(id, [line]);
  }
  if (!charges.size) charges.set(invoice.vatRateId, []);

  const sharesWithoutSetOff = Array.from(
    charges,
    ([vatRateId, group]): Omit<InvoiceShare, "setOff"> => {
      const {
        accounts,
        totals: { total: subtotal, roundingDifference },
      } = chargeTotals(group);
      let vat = 0n;
      if (!isNullish(vatRateId)) {
        const rate = rates.get(vatRateId);
        assertNonNullish(rate, `VAT rate ${vatRateId} of the invoice is not loaded`);
        vat = computeVat({ amount: subtotal, rate: rate.rate });
      }
      return {
        vatRateId,
        accounts: Array.from(accounts, ([accountId, amount]) => ({ accountId, amount })),
        roundingDifference,
        subtotal,
        vat,
        total: subtotal + vat,
      };
    },
  );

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
