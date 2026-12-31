import { assertNonNullish, type Option } from "@usenullish/nullish-common";
import type { Tx } from "@usenullish/nullish-db";
import { getCurrency } from "@usenullish/nullish-queries";
import type { Composites } from "@usenullish/nullish-schema/composites";
import { EXCHANGE_RATE_ONE } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { EngineError } from "../../errors";
import { getSystemAccounts } from "../../ledger/_helpers/accounts-system";
import { reversingCredits } from "./invoice-credits";
import { getAccountingSetting } from "../../core/_helpers/accounting-settings";
import { toBaseAmount, toSignedBaseAmount } from "../../_utils/currency";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type Postings = Composites["Journal"]["Insert"]["postings"];
type Posting = Postings[number];
type Account = Pick<Posting, "accountId">;

export interface InvoiceValuation {
  baseCurrency: Records["Core"]["Currencies"]["Select"];
  decimalsShift: number;
  foreign: boolean;
}

export const loadInvoiceValuation = async ({
  tx,
  invoice: { organizationId, currency },
}: {
  tx: Tx;
  invoice: Invoice;
}): Promise<InvoiceValuation> => {
  const { baseCurrency: code } = await getAccountingSetting({ tx, organizationId });
  const [baseCurrency, foreignCurrency] = await Promise.all([
    getCurrency({ tx, code }),
    code === currency ? undefined : getCurrency({ tx, code: currency }),
  ]);
  return {
    baseCurrency,
    decimalsShift: baseCurrency.decimals - (foreignCurrency ?? baseCurrency).decimals,
    foreign: code !== currency,
  };
};

const basePosting = ({
  currency,
  accountId,
  amount,
}: Account & { currency: string; amount: bigint }): Posting => ({
  currency,
  accountId,
  exchangeRate: EXCHANGE_RATE_ONE,
  description: null,
  vatRateId: null,
  debit: amount > 0n ? amount : 0n,
  credit: amount < 0n ? -amount : 0n,
});

const roundingCorrection = ({
  amount,
  settled,
  exchangeRate,
  decimalsShift,
}: {
  amount: bigint;
  settled: bigint;
  exchangeRate: number;
  decimalsShift: number;
}) => {
  const base = (value: bigint) => toBaseAmount({ amount: value, decimalsShift, exchangeRate });
  return base(settled + amount) - base(settled) - base(amount);
};

// Keep each instalment in the original currency. Its carrying value in the ledger
// is the change in the rounded cumulative amount, including any earlier set-offs.
export const clearPosting = ({
  posting,
  settled,
  valuation: { foreign, decimalsShift, baseCurrency },
}: {
  posting: Posting;
  settled: bigint;
  valuation: InvoiceValuation;
}): Postings => {
  if (!foreign || settled === 0n) return [posting];

  const { debit, credit, accountId, exchangeRate } = posting;
  const correction = roundingCorrection({
    amount: debit + credit,
    settled,
    exchangeRate,
    decimalsShift,
  });
  if (correction === 0n) return [posting];

  return [
    posting,
    basePosting({
      accountId,
      amount: debit > 0n ? correction : -correction,
      currency: baseCurrency.code,
    }),
  ];
};

export const exchangeGain = ({
  amount,
  exchangeRate,
  invoice,
  valuation: { decimalsShift },
}: {
  amount: bigint;
  exchangeRate: number;
  invoice: Invoice;
  valuation: InvoiceValuation;
}): bigint =>
  exchangeRate === invoice.exchangeRate
    ? 0n
    : toBaseAmount({ amount, exchangeRate, decimalsShift }) -
      toBaseAmount({ amount, exchangeRate: invoice.exchangeRate, decimalsShift });

// PostgreSQL rounds each row separately. Compute the residual only after the
// actual splits and any realized exchange gains or losses are known.
export const balanceInvoicePostings = ({
  postings,
  valuation: {
    foreign,
    baseCurrency: { code: currency },
    decimalsShift,
  },
  rounding,
  gain = 0n,
  gains,
  losses,
}: {
  postings: Postings;
  valuation: InvoiceValuation;
  rounding: Account;
  gain?: bigint;
  gains?: Option<Account>;
  losses?: Option<Account>;
}): Postings => {
  if (!foreign) return postings;

  if (gain !== 0n) {
    const account = gain > 0n ? gains : losses;
    assertNonNullish(account, "Missing exchange rate system account");
    postings.push(basePosting({ accountId: account.accountId, amount: -gain, currency }));
  }

  let nominal = 0n;
  let balance = 0n;
  for (const row of postings) {
    const amount = row.debit - row.credit;
    if (row.currency === currency) {
      balance += amount;
    } else {
      nominal += amount;
      balance += toSignedBaseAmount({ amount, decimalsShift, exchangeRate: row.exchangeRate });
    }
  }
  if (nominal !== 0n) {
    throw new EngineError("The invoice journal does not balance in the invoice currency.");
  }

  if (balance !== 0n) {
    postings.push(basePosting({ accountId: rounding.accountId, amount: -balance, currency }));
  }
  return postings;
};

// Another invoice may have consumed more of the same credit. Release its
// current carrying value while reversing every other original row unchanged.
export const priceReversal = async ({
  tx,
  invoice,
  postings,
}: {
  tx: Tx;
  invoice: Invoice;
  postings: Postings;
}): Promise<Postings> => {
  const valuation = await loadInvoiceValuation({ tx, invoice });
  if (!valuation.foreign) return postings;
  const credits = await reversingCredits({ tx, invoice });
  if (credits.length === 0) return postings;

  const { rounding_differences: rounding } = await getSystemAccounts({
    tx,
    organizationId: invoice.organizationId,
  });
  assertNonNullish(rounding, "Missing rounding differences account");
  const {
    baseCurrency: { code: currency },
    decimalsShift,
  } = valuation;
  const liabilities = new Set(credits.map(({ accountId }) => accountId));
  const reversed = postings.filter(
    (row) => row.currency !== currency || !liabilities.has(row.accountId),
  );
  for (const { accountId, amount, settled, exchangeRate } of credits) {
    const correction = roundingCorrection({ amount, settled, exchangeRate, decimalsShift });
    if (correction !== 0n) {
      reversed.push(basePosting({ currency, accountId, amount: -correction }));
    }
  }

  return balanceInvoicePostings({ postings: reversed, valuation, rounding });
};
