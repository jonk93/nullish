import { describe, expect, test } from "bun:test";
import { CurrencyType, InvoiceLineType, InvoiceStatus } from "@usenullish/nullish-schema/db";
import { buildInvoiceTemplateData } from "../../../../src/jobs/workers/pdf-invoices/_data";

const organization = {
  name: "Acme Inc.",
  careOf: null,
  address: "1 Main Street",
  buildingNumber: null,
  postalCode: "10001",
  city: "New York",
  country: "US",
  email: "hello@acme.test",
  phone: "+12125550100",
  website: "https://acme.test",
};

const client = {
  name: "Client LLC",
  careOf: "c/o Jane Doe",
  address: "Side Street",
  buildingNumber: "2",
  postalCode: "94105",
  city: "San Francisco",
  country: "US",
};

const bankRelation = { iban: "CH9300762011623852957" };

const invoice = {
  number: 42,
  status: InvoiceStatus.OPEN,
  issueOn: new Date(Date.UTC(2026, 2, 1)),
  dueOn: new Date(Date.UTC(2026, 2, 31)),
  currency: "USD",
};

const VAT_RATE_ID = "33333333-3333-4333-8333-333333333333";
const REDUCED_VAT_RATE_ID = "44444444-4444-4444-8444-444444444444";

const amounts = {
  totals: { roundingDifference: 0n, subtotal: 100000n, vat: 8100n, total: 108100n },
  shares: [{ vatRateId: VAT_RATE_ID, subtotal: 100000n, vat: 8100n, total: 108100n }],
  balance: { setOff: 0n, paid: 0n, remaining: 108100n },
};

const withoutVat = (total: bigint, roundingDifference = 0n) => ({
  totals: { roundingDifference, subtotal: total, vat: 0n, total },
  shares: [{ vatRateId: null, subtotal: total, vat: 0n, total }],
  balance: { setOff: 0n, paid: 0n, remaining: total },
});

const USD = { code: "USD", decimals: 2, type: CurrencyType.FIAT };

const lines = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    type: InvoiceLineType.ITEM,
    description: "Consulting",
    quantity: 2.5,
    unitPrice: 1250n,
    createdAt: new Date(Date.UTC(2026, 2, 1)),
    updatedAt: new Date(Date.UTC(2026, 2, 1)),
    version: 1,
    vatRateId: null,
    accountId: null,
    setOffPostingId: null,
    amount: 3125n,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    type: InvoiceLineType.DISCOUNT,
    description: "Loyalty",
    quantity: 1,
    unitPrice: 500n,
    createdAt: new Date(Date.UTC(2026, 2, 1)),
    updatedAt: new Date(Date.UTC(2026, 2, 1)),
    version: 1,
    vatRateId: null,
    accountId: null,
    setOffPostingId: null,
    amount: -500n,
  },
];

const build = (args: Partial<Parameters<typeof buildInvoiceTemplateData>[0]> = {}) =>
  buildInvoiceTemplateData({
    language: "en",
    invoice,
    amounts,
    organization,
    client,
    bankRelation,
    currency: USD,
    lines,
    vatRates: [{ id: VAT_RATE_ID, rate: 8.1 }],
    vatSettings: { vatNumber: "CHE-123.456.789 MWST" },
    qrBill: "<svg></svg>",
    ...args,
  });

describe("buildInvoiceTemplateData", () => {
  test("puts the data under the nullish root", () => {
    expect(Object.keys(build())).toEqual(["nullish"]);
  });

  test("returns the organization with its address, communication, IBAN and VAT number", () => {
    expect(build().nullish.organization).toEqual({
      ...organization,
      country: { code: "US", name: "United States" },
      iban: "CH93 0076 2011 6238 5295 7",
      vatNumber: "CHE-123.456.789 MWST",
    });
  });

  test("returns no VAT number without VAT settings", () => {
    expect(build({ vatSettings: undefined }).nullish.organization.vatNumber).toBeNull();
  });

  test("returns no IBAN without bank account", () => {
    expect(build({ bankRelation: undefined }).nullish.organization.iban).toBeNull();
  });

  test("formats the amount of a payment in Frankencoin", () => {
    const frankencoin = {
      icon: "<svg></svg>",
      qr: "<svg></svg>",
      url: "https://app.frankencoin.com/transfer",
      amount: 1250500000000000000000n,
      address: "0x963ec454423cd543db08bc38fc7b3036b425b301",
      chain: "Base",
      reference: "48291736501928374615",
    };

    expect(build({ frankencoin }).nullish.frankencoin).toEqual({
      ...frankencoin,
      amount: "1,250.50 ZCHF",
    });
  });

  test("returns no payment in Frankencoin without wallet", () => {
    expect(build().nullish.frankencoin).toBeNull();
  });

  test("returns the client with its address", () => {
    expect(build().nullish.client).toEqual({
      ...client,
      country: { code: "US", name: "United States" },
    });
  });

  test("names the countries in the language of the document", () => {
    const { organization, client } = build({ language: "de" }).nullish;

    expect(organization.country?.name).toBe("Vereinigte Staaten");
    expect(client.country?.name).toBe("Vereinigte Staaten");
  });

  test("returns no country when the organization or the client has none", () => {
    const { nullish } = build({
      organization: { ...organization, country: null },
      client: { ...client, country: null },
    });

    expect(nullish.organization.country).toBeNull();
    expect(nullish.client.country).toBeNull();
  });

  test("returns the number of the invoice as text", () => {
    expect(build().nullish.invoice.number).toBe("42");
  });

  test("returns the status of the invoice", () => {
    expect(build().nullish.invoice.status).toBe(InvoiceStatus.OPEN);
  });

  test("returns the draft status of a draft", () => {
    const data = build({ invoice: { ...invoice, number: null, status: InvoiceStatus.DRAFT } });

    expect(data.nullish.invoice.status).toBe(InvoiceStatus.DRAFT);
  });

  test("returns no number for a draft", () => {
    expect(build({ invoice: { ...invoice, number: null } }).nullish.invoice.number).toBeNull();
  });

  test("formats the dates in the language of the document and the country of the organization", () => {
    const { issueOn, dueOn } = build().nullish.invoice;

    expect(issueOn).toBe("03/01/2026");
    expect(dueOn).toBe("03/31/2026");
  });

  test("formats the dates in the language of the document alone when the organization has no country", () => {
    const data = build({ language: "de", organization: { ...organization, country: null } });

    expect(data.nullish.invoice.issueOn).toBe("01.03.2026");
  });

  test("returns no due date when the invoice has none", () => {
    expect(build({ invoice: { ...invoice, dueOn: null } }).nullish.invoice.dueOn).toBeNull();
  });

  test("formats the totals with the currency", () => {
    const { subtotal, vat, total } = build().nullish.invoice;

    expect(subtotal).toBe("$1,000.00");
    expect(vat).toBe("$81.00");
    expect(total).toBe("$1,081.00");
  });

  test("formats the VAT rate in percent", () => {
    expect(build().nullish.invoice.vatRate).toBe("8.1 %");
  });

  test("returns no VAT nor VAT rate when the invoice has no VAT rate", () => {
    const { vat, vatRate } = build({ amounts: withoutVat(100000n), vatRates: [] }).nullish.invoice;

    expect(vat).toBeNull();
    expect(vatRate).toBeNull();
  });

  test("returns the VAT by rate and no single rate when the lines have several", () => {
    const { vat, vatRate, vats } = build({
      amounts: {
        totals: { roundingDifference: 0n, subtotal: 150000n, vat: 9400n, total: 159400n },
        shares: [
          { vatRateId: VAT_RATE_ID, subtotal: 100000n, vat: 8100n, total: 108100n },
          { vatRateId: REDUCED_VAT_RATE_ID, subtotal: 50000n, vat: 1300n, total: 51300n },
        ],
        balance: { setOff: 0n, paid: 0n, remaining: 159400n },
      },
      vatRates: [
        { id: VAT_RATE_ID, rate: 8.1 },
        { id: REDUCED_VAT_RATE_ID, rate: 2.6 },
      ],
    }).nullish.invoice;

    expect(vat).toBe("$94.00");
    expect(vatRate).toBeNull();
    expect(vats).toEqual([
      { rate: "8.1 %", subtotal: "$1,000.00", amount: "$81.00" },
      { rate: "2.6 %", subtotal: "$500.00", amount: "$13.00" },
    ]);
  });

  test("returns the VAT of a single rate in the list too", () => {
    expect(build().nullish.invoice.vats).toEqual([
      { rate: "8.1 %", subtotal: "$1,000.00", amount: "$81.00" },
    ]);
  });

  test("refuses to omit a missing VAT rate", () => {
    expect(() => build({ vatRates: [] })).toThrow(VAT_RATE_ID);
  });

  test.each([
    { setOff: 35000n, paid: 50000n, remaining: 23100n, expected: "$231.00" },
    { setOff: 35000n, paid: 73100n, remaining: 0n, expected: "$0.00" },
    { setOff: 0n, paid: 50000n, remaining: 58100n, expected: "$581.00" },
  ])(
    "prints the outstanding balance after a payment of $paid and set-off of $setOff",
    ({ expected, ...balance }) => {
      const { invoice } = build({ amounts: { ...amounts, balance } }).nullish;
      expect(invoice.total).toBe("$1,081.00");
      expect(invoice.payable).toBe(expected);
      expect(invoice.paid).toBe(balance.paid === 50000n ? "-$500.00" : "-$731.00");
    },
  );

  test("omits the separate amount due when it equals the gross amount", () => {
    const { invoice, setOffs } = build().nullish;

    expect(invoice.payable).toBeNull();
    expect(setOffs).toEqual([]);
  });

  test("keeps the set-offs out of the lines and returns what remains to pay", () => {
    const {
      invoice,
      setOffs,
      lines: charged,
    } = build({
      amounts: { ...amounts, balance: { setOff: 35000n, paid: 0n, remaining: 73100n } },
      lines: [
        ...lines,
        {
          id: "55555555-5555-4555-8555-555555555555",
          createdAt: new Date(Date.UTC(2026, 2, 1)),
          updatedAt: new Date(Date.UTC(2026, 2, 1)),
          version: 1,
          vatRateId: null,
          setOffPostingId: "77777777-7777-4777-8777-777777777777",
          accountId: "66666666-6666-4666-8666-666666666666",
          type: InvoiceLineType.SETOFF,
          description: "Advance payment",
          quantity: 1,
          unitPrice: 35000n,
          amount: -35000n,
        },
      ],
    }).nullish;

    expect(charged).toHaveLength(2);
    expect(setOffs).toEqual([{ description: "Advance payment", amount: "-$350.00" }]);
    expect(invoice.total).toBe("$1,081.00");
    expect(invoice.payable).toBe("$731.00");
  });

  test("formats the quantity, the unit price and the amount of the lines in their order", () => {
    expect(build().nullish.lines).toEqual([
      {
        type: InvoiceLineType.ITEM,
        description: "Consulting",
        quantity: "2.5",
        unitPrice: "$12.50",
        amount: "$31.25",
      },
      {
        type: InvoiceLineType.DISCOUNT,
        description: "Loyalty",
        quantity: "1",
        unitPrice: "$5.00",
        amount: "-$5.00",
      },
    ]);
  });

  test("returns no rounding difference when there is none", () => {
    expect(build().nullish.invoice.roundingDifference).toBeNull();
  });

  test("formats the rounding difference with the currency", () => {
    const data = build({
      amounts: withoutVat(2n, 1n),
    });

    expect(data.nullish.invoice.roundingDifference).toBe("$0.01");
  });

  test("appends the code of a currency that is not ISO 4217", () => {
    const data = build({
      invoice: { ...invoice, currency: "BTC" },
      amounts: withoutVat(150000000n),
      currency: { code: "BTC", decimals: 8, type: CurrencyType.CRYPTO },
      vatRates: [],
    });

    expect(data.nullish.invoice.total).toBe("1.5 BTC");
  });

  test("returns the QR-bill", () => {
    expect(build().nullish.qrBill).toBe("<svg></svg>");
  });

  test("returns no QR-bill when there is none", () => {
    expect(build({ qrBill: undefined }).nullish.qrBill).toBeUndefined();
  });

  test("throws when the data does not match the schema", () => {
    expect(() => build({ organization: { ...organization, email: "not an email" } })).toThrow();
  });
});
