import { assertNonNullish, isArrayEmpty, nonNullish } from "@usenullish/nullish-common";
import type { Tx } from "@usenullish/nullish-db";
import { insertJournal } from "@usenullish/nullish-queries";
import {
  EXCHANGE_RATE_ONE,
  VatPaymentMethod,
  VatRemunerationMethod,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { isPre2024Rate, parseRate, taxOnBase } from "../../_utils/vat";
import { getSystemAccounts } from "../../ledger/_helpers/accounts-system";
import { getAccountingSetting } from "./accounting-settings";
import { getVatMethods } from "./vat";
import { getNetRateBookings } from "./vat-declaration";

interface NetRateTotal {
  rate: bigint;
  taxableBase: bigint;
  taxAmount: bigint;
  matched: boolean;
}

// The declaration rounds once per net rate and box. The ledger rounds each sale and
// realizes cash-basis VAT cumulatively. Reconcile only amounts attributable to rounding.
export const reconcileVatRounding = async ({
  tx,
  period: { organizationId, startOn, endOn },
}: {
  tx: Tx;
  period: Records["Core"]["VatPeriods"]["Select"];
}): Promise<boolean> => {
  const methods = await getVatMethods({ tx, organizationId, validOn: startOn });
  if (methods?.paymentMethod !== VatPaymentMethod.NET_RATE) return false;

  const { baseCurrency } = await getAccountingSetting({ tx, organizationId });
  if (baseCurrency !== "CHF") return false;

  const { remunerationMethod } = methods;
  const bookings = await getNetRateBookings({
    tx,
    organizationId,
    startOn,
    endOn,
    remunerationMethod,
  });
  const totals = new Map<string, NetRateTotal>();

  for (const {
    netRate,
    startOn: rateStart,
    taxableBase,
    taxAmount,
    invoiceId,
    foreign,
    migrated,
  } of bookings) {
    assertNonNullish(netRate);
    const key = `VAT ${isPre2024Rate(rateStart) ? 322 : 323} · ${netRate}%`;
    const rate = parseRate(netRate);
    const total = totals.get(key) ?? { rate, taxableBase: 0n, taxAmount: 0n, matched: true };

    // Per booking, a CHF sale must match exactly. A partial receipt can carry a cent
    // from each of two roundings (the share's allocation and cumulative VAT). Never
    // clear missing tax or unverified imported postings through the rounding account.
    const difference = taxOnBase({ taxableBase, rate }) - taxAmount;
    const cash = nonNullish(invoiceId) && remunerationMethod === VatRemunerationMethod.RECEIVED;
    const tolerance = cash ? 2n : foreign ? 1n : 0n;
    if (migrated || difference > tolerance || difference < -tolerance) total.matched = false;

    total.taxableBase += taxableBase;
    total.taxAmount += taxAmount;
    totals.set(key, total);
  }

  const adjustments = [...totals].flatMap(([description, total]) => {
    const amount = taxOnBase(total) - total.taxAmount;
    return total.matched && amount !== 0n ? [{ description, amount }] : [];
  });
  if (isArrayEmpty(adjustments)) return false;

  const { vat_tax_due: taxDue, rounding_differences: rounding } = await getSystemAccounts({
    tx,
    organizationId,
  });
  assertNonNullish(taxDue);
  assertNonNullish(rounding);

  await insertJournal({
    tx,
    values: {
      entry: {
        organizationId,
        validOn: endOn,
        reference: `VAT rounding ${startOn.toISOString().slice(0, 10)} – ${endOn.toISOString().slice(0, 10)}`,
      },
      postings: adjustments.flatMap(({ description, amount }) => {
        const common = {
          description,
          currency: baseCurrency,
          exchangeRate: EXCHANGE_RATE_ONE,
          vatRateId: null,
        };
        const debit = amount < 0n ? -amount : 0n;
        const credit = amount > 0n ? amount : 0n;
        return [
          { ...common, accountId: taxDue.accountId, debit, credit },
          { ...common, accountId: rounding.accountId, debit: credit, credit: debit },
        ];
      }),
    },
  });
  return true;
};
