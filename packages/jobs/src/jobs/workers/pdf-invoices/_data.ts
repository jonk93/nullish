import {
  assertNonNullish,
  formatDate,
  formatDecimal,
  formatIban,
  isNullish,
  type Nullable,
  type Option,
} from "@usenullish/nullish-common";
import type { Composites } from "@usenullish/nullish-schema/composites";
import {
  InvoiceLineType,
  QUANTITY_DECIMALS,
  RATE_DECIMALS,
  CurrencyType,
  WALLET_CURRENCY,
  WALLET_DECIMALS,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { type InvoiceTemplateData, InvoiceTemplateDataSchema } from "@usenullish/nullish-templates";
import type { FrankencoinPayment } from "./_helpers/frankencoin";
import { formatTemplateAmount, templateLocale } from "../_utils/format";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type LineSummary = Composites["LineSummaries"]["Select"];
type Organization = Records["Core"]["Organizations"]["Select"];
type Client = Records["Billing"]["Clients"]["Select"];
type BankRelation = Records["Core"]["BankRelations"]["Select"];
type Currency = Records["Core"]["Currencies"]["Select"];
type VatRate = Records["Core"]["VatRates"]["Select"];
type VatSettings = Records["Core"]["VatSettings"]["Select"];
type TemplateContent = Records["Core"]["TemplateContents"]["Select"];
type Amounts = Composites["InvoiceSummaries"]["Amounts"];

type Address = "careOf" | "address" | "buildingNumber" | "postalCode" | "city" | "country";

export const buildInvoiceTemplateData = ({
  language,
  invoice,
  amounts: { totals, shares, balance },
  organization,
  client,
  bankRelation,
  currency,
  lines,
  vatRates,
  vatSettings,
  qrBill,
  frankencoin,
}: {
  language: TemplateContent["language"];
  invoice: Pick<Invoice, "number" | "status" | "issueOn" | "dueOn" | "currency">;
  amounts: Amounts;
  organization: Pick<Organization, "name" | Address | "email" | "phone" | "website">;
  client: Pick<Client, "name" | Address>;
  bankRelation: Option<Pick<BankRelation, "iban">>;
  currency: Pick<Currency, "code" | "decimals" | "type">;
  lines: LineSummary[];
  vatRates: Pick<VatRate, "id" | "rate">[];
  vatSettings: Option<Pick<VatSettings, "vatNumber">>;
  qrBill: Option<string>;
  frankencoin?: Nullable<FrankencoinPayment>;
}): InvoiceTemplateData => {
  const locale = templateLocale({ language, country: organization.country });

  const toAmount = (amount: bigint): string => formatTemplateAmount({ locale, amount, currency });

  const countryNames = new Intl.DisplayNames([language], { type: "region" });

  const toCountry = (code: Organization["country"] | Client["country"]) =>
    isNullish(code) ? null : { code, name: countryNames.of(code) };

  const toDecimal = ({
    value,
    maximumFractionDigits,
  }: {
    value: string;
    maximumFractionDigits: number;
  }): string => {
    const formatted = formatDecimal({ locale, value, maximumFractionDigits });

    assertNonNullish(
      formatted,
      `Unexpected error while preparing PDF: Value ${value} cannot be formatted.`,
    );

    return formatted;
  };

  const toRate = (rate: VatRate["rate"]): string =>
    `${toDecimal({ value: `${rate}`, maximumFractionDigits: RATE_DECIMALS })} %`;

  const rates = new Map(vatRates.map(({ id, rate }) => [id, rate]));
  const vats = shares.flatMap(({ vatRateId, subtotal, vat }) => {
    if (isNullish(vatRateId)) {
      return [];
    }
    const rate = rates.get(vatRateId);
    assertNonNullish(rate, `VAT rate ${vatRateId} missing while preparing invoice PDF`);

    return [{ rate: toRate(rate), subtotal: toAmount(subtotal), amount: toAmount(vat) }];
  });

  const [singleVat, ...otherVats] = vats;

  return InvoiceTemplateDataSchema.parse({
    nullish: {
      organization: {
        name: organization.name,
        careOf: organization.careOf,
        address: organization.address,
        buildingNumber: organization.buildingNumber,
        postalCode: organization.postalCode,
        city: organization.city,
        country: toCountry(organization.country),
        email: organization.email,
        phone: organization.phone,
        website: organization.website,
        iban: isNullish(bankRelation?.iban) ? null : formatIban(bankRelation.iban),
        vatNumber: vatSettings?.vatNumber ?? null,
      },
      client: {
        name: client.name,
        careOf: client.careOf,
        address: client.address,
        buildingNumber: client.buildingNumber,
        postalCode: client.postalCode,
        city: client.city,
        country: toCountry(client.country),
      },
      invoice: {
        number: isNullish(invoice.number) ? null : `${invoice.number}`,
        status: invoice.status,
        issueOn: formatDate({ locale, date: invoice.issueOn }),
        dueOn: isNullish(invoice.dueOn) ? null : formatDate({ locale, date: invoice.dueOn }),
        currency: invoice.currency,
        roundingDifference:
          totals.roundingDifference === 0n ? null : toAmount(totals.roundingDifference),
        subtotal: toAmount(totals.subtotal),
        vat: isNullish(singleVat) ? null : toAmount(totals.vat),
        vatRate: isNullish(singleVat) || otherVats.length > 0 ? null : singleVat.rate,
        vats,
        total: toAmount(totals.total),
        paid: balance.paid === 0n ? null : toAmount(-balance.paid),
        payable: balance.remaining === totals.total ? null : toAmount(balance.remaining),
      },
      setOffs: lines
        .filter(({ type }) => type === InvoiceLineType.SETOFF)
        .map(({ description, amount }) => ({ description, amount: toAmount(amount) })),
      lines: lines
        .filter(({ type }) => type !== InvoiceLineType.SETOFF)
        .map(({ type, description, quantity, unitPrice, amount }) => ({
          type,
          description,
          quantity: toDecimal({
            value: `${quantity}`,
            maximumFractionDigits: QUANTITY_DECIMALS,
          }),
          unitPrice: toAmount(unitPrice),
          amount: toAmount(amount),
        })),
      frankencoin: isNullish(frankencoin)
        ? null
        : {
            ...frankencoin,
            amount: formatTemplateAmount({
              locale,
              amount: frankencoin.amount,
              currency: {
                code: WALLET_CURRENCY,
                decimals: WALLET_DECIMALS,
                type: CurrencyType.CRYPTO,
              },
            }),
          },
      qrBill,
    },
  });
};
