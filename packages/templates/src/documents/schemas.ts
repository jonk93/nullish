import * as z from "zod";
import { RecordsSchema } from "@usenullish/nullish-schema/records";
import { SALARY_CERTIFICATE_KIND_BOXES, SalaryCertificateBox } from "@usenullish/nullish-schema/db";

const { InsertOrganizationsSchema, SelectOrganizationsSchema } =
  RecordsSchema.Core.OrganizationsSchema;
const { InsertClientsSchema, SelectClientsSchema } = RecordsSchema.Billing.ClientsSchema;
const { SelectInvoicesSchema, SelectLinesSchema } = RecordsSchema.Billing.InvoicesSchema;

const ADDRESS_FIELDS = {
  careOf: true,
  address: true,
  buildingNumber: true,
  postalCode: true,
  city: true,
} as const;

const CountrySchema = z
  .strictObject({
    code: SelectOrganizationsSchema.shape.country
      .unwrap()
      .describe("ISO 3166-1 alpha-2 code of the country, e.g. CH"),
    name: z.string().describe("Name of the country in the language of the document"),
  })
  .nullable();

export const InvoiceTemplateDataSchema = z.strictObject({
  nullish: z.strictObject({
    organization: z.strictObject({
      name: SelectOrganizationsSchema.shape.name.describe(
        "Name of the organization issuing the invoice",
      ),
      ...InsertOrganizationsSchema.pick({
        ...ADDRESS_FIELDS,
        email: true,
        phone: true,
        website: true,
      }).shape,
      country: CountrySchema,
      iban: z
        .string()
        .nullable()
        .describe(
          "IBAN of the bank account chosen for the invoice, formatted in groups of four, null without bank account",
        ),
      vatNumber: z
        .string()
        .nullable()
        .describe(
          "VAT number of the organization, e.g. CHE-123.456.789 MWST, null when it has no VAT settings",
        ),
    }),
    client: z.strictObject({
      name: SelectClientsSchema.shape.name.describe("Name of the client the invoice is issued to"),
      ...InsertClientsSchema.pick(ADDRESS_FIELDS).shape,
      country: CountrySchema,
    }),
    invoice: z.strictObject({
      number: z.string().nullable().describe("Number of the invoice, null for a draft"),
      status: SelectInvoicesSchema.shape.status.describe(
        "Status of the invoice: draft, open, paid, uncollectible or void",
      ),
      issueOn: z.string().describe("Issue date, formatted in the language of the document"),
      dueOn: z.string().nullable().describe("Due date, formatted in the language of the document"),
      currency: SelectInvoicesSchema.shape.currency,
      roundingDifference: z
        .string()
        .nullable()
        .describe(
          "Difference between the sum of the line amounts and the subtotal, formatted with its currency, null without difference",
        ),
      subtotal: z.string().describe("Total of the lines without VAT, formatted with its currency"),
      vat: z
        .string()
        .nullable()
        .describe("VAT of all rates, formatted with its currency, null without VAT rate"),
      vatRate: z
        .string()
        .nullable()
        .describe(
          "VAT rate in percent, e.g. 8.1 %, null without VAT rate or when the lines have several, see vats",
        ),
      vats: z
        .array(
          z.strictObject({
            rate: z.string().describe("VAT rate in percent, e.g. 8.1 %"),
            subtotal: z
              .string()
              .describe("Total of the lines at this rate without VAT, formatted with its currency"),
            amount: z.string().describe("VAT at this rate, formatted with its currency"),
          }),
        )
        .describe("VAT by rate: a line follows the rate of the invoice or its own"),
      total: z.string().describe("Total including VAT, formatted with its currency"),
      paid: z.string().nullable().describe("Payments already applied, negative and formatted with currency, null without payments"),
      payable: z
        .string()
        .nullable()
        .describe(
          "Outstanding balance after set-offs and payments, formatted with currency, null when equal to the total",
        ),
    }),
    lines: z.array(
      z.strictObject({
        type: SelectLinesSchema.shape.type,
        description: SelectLinesSchema.shape.description,
        quantity: z.string().describe("Quantity, formatted in the language of the document"),
        unitPrice: z.string().describe("Unit price, formatted with its currency"),
        amount: z
          .string()
          .describe("Amount of the line, negative for a discount, formatted with its currency"),
      }),
    ),
    setOffs: z
      .array(
        z.strictObject({
          description: SelectLinesSchema.shape.description,
          amount: z.string().describe("Amount set off, negative, formatted with its currency"),
        }),
      )
      .describe(
        "What the client is owed and is settled against the total, after VAT. Not part of the lines",
      ),
    frankencoin: z
      .strictObject({
        icon: z.string().describe("SVG of the Frankencoin coin, to insert unescaped with | raw"),
        qr: z.string().describe("SVG of the QR code of the link, to insert unescaped with | raw"),
        url: z.string().describe("Link to pay in the Frankencoin app, with the reference"),
        amount: z.string().describe("Amount to pay in ZCHF, formatted"),
        address: z.string().describe("Address of the wallet"),
        chain: z.string().describe("Name of the chain of the wallet, e.g. Ethereum"),
        reference: z.string().describe("Reference to give with the transfer"),
      })
      .nullish()
      .describe("Payment in Frankencoin (ZCHF), absent for a draft, without wallet or in another currency"),
    qrBill: z
      .string()
      .optional()
      .describe(
        "SVG of the QR-bill payment part, to insert unescaped with [[ nullish.qrBill | raw ]]. Absent for a draft or without bank account.",
      ),
  }),
});

export type InvoiceTemplateData = z.infer<typeof InvoiceTemplateDataSchema>;

const { SelectEmployeesSchema } = RecordsSchema.Payroll.EmployeesSchema;
const { SelectSalaryCertificatesSchema } = RecordsSchema.Payroll.SalaryCertificatesSchema;
const { SelectOrganizationContactsSchema } = RecordsSchema.Core.OrganizationContactsSchema;

const SalaryCertificateBoxesSchema = z.strictObject(
  Object.fromEntries(
    Object.values(SalaryCertificateBox).map((box) => [
      box,
      z
        .string()
        .nullable()
        .describe(
          `Amount of box ${box}, in whole units of the base currency without its code, e.g. 84'500, a deduction as a positive amount, null without amount`,
        ),
    ]),
  ) as Record<SalaryCertificateBox, z.ZodNullable<z.ZodString>>,
);

const SalaryCertificateKindsSchema = z.strictObject(
  Object.fromEntries(
    SALARY_CERTIFICATE_KIND_BOXES.map((box) => [
      box,
      z
        .string()
        .nullable()
        .describe(
          `Kind of the amount of box ${box}, the names of its wage types, e.g. Bonus, Commission, null without amount`,
        ),
    ]),
  ) as Record<(typeof SALARY_CERTIFICATE_KIND_BOXES)[number], z.ZodNullable<z.ZodString>>,
);

const SalaryCertificateSchema = z.strictObject({
  employee: z.strictObject({
    ...SelectEmployeesSchema.pick({
      firstName: true,
      lastName: true,
      socialInsuranceNumber: true,
      ...ADDRESS_FIELDS,
    }).shape,
    country: CountrySchema,
    bornOn: z.string().describe("Birth date, formatted in the language of the document"),
  }),
  year: SelectSalaryCertificatesSchema.shape.year,
  status: SelectSalaryCertificatesSchema.shape.status.describe(
    "Status of the salary certificate: draft or issued",
  ),
  startOn: z
    .string()
    .describe(
      "First day of the period, the first entry of the year, formatted in the language of the document",
    ),
  endOn: z
    .string()
    .describe(
      "Last day of the period, the last exit of the year, formatted in the language of the document",
    ),
  issuedOn: z.string().describe("Issue date, formatted in the language of the document"),
  freeTransport: z.boolean().describe("Letter F: free transport between home and work"),
  canteenMeals: z.boolean().describe("Letter G: canteen meals or lunch vouchers"),
  standardExpenses: z
    .boolean()
    .describe("Box 13.1.1: the travel, meals and lodging expenses are paid by a standard rate"),
  boxes: SalaryCertificateBoxesSchema,
  kinds: SalaryCertificateKindsSchema,
  grossSalary: z
    .string()
    .describe("Box 8: the gross salary, the sum of boxes 1 to 7, in whole units of the base currency without its code"),
  netSalary: z
    .string()
    .describe(
      "Box 11: the net salary, the gross salary minus boxes 9 and 10, in whole units of the base currency without its code",
    ),
  otherBenefits: z
    .string()
    .nullable()
    .describe("Box 14: the other benefits the employer cannot value, null without"),
  remarks: z.string().nullable().describe("Box 15: the remarks, null without"),
});

export const SalaryCertificateTemplateDataSchema = z.strictObject({
  nullish: z.strictObject({
    organization: z.strictObject({
      name: SelectOrganizationsSchema.shape.name.describe(
        "Name of the organization issuing the salary certificates",
      ),
      ...InsertOrganizationsSchema.pick(ADDRESS_FIELDS).shape,
      country: CountrySchema,
    }),
    contact: z.strictObject({
      ...SelectOrganizationContactsSchema.pick({ firstName: true, lastName: true }).shape,
      phone: SelectOrganizationContactsSchema.shape.phone
        .unwrap()
        .describe("Phone number of the person responsible for the salary certificates"),
    }),
    certificates: z
      .array(SalaryCertificateSchema)
      .min(1)
      .describe("The salary certificates to print, one per page"),
  }),
});

export type SalaryCertificateTemplateData = z.infer<typeof SalaryCertificateTemplateDataSchema>;

const { SelectPayslipsSchema } = RecordsSchema.Payroll.PayslipsSchema;

const PayslipAmountSchema = z.string().describe("Amount with its currency, e.g. CHF 5'000.00");

const PayslipLineSchema = z.strictObject({
  name: z.string().describe("Name of the wage type in the language of the document"),
  quantity: z.string().describe("Quantity, formatted in the language of the document"),
  unitPrice: PayslipAmountSchema,
  amount: PayslipAmountSchema.describe(
    "Amount of the line, negative when it is deducted, with its currency, e.g. CHF 5'000.00",
  ),
});

const PayslipDeductionSchema = z.strictObject({
  name: z.string().describe("Name of the contribution in the language of the document"),
  base: PayslipAmountSchema.nullable().describe(
    "Salary the rate applies to, null for a fixed amount, e.g. the pension fund",
  ),
  rate: z
    .string()
    .nullable()
    .describe("Rate in percent, e.g. 5.3 %, null for a fixed amount, e.g. the pension fund"),
  amount: PayslipAmountSchema.describe(
    "Amount deducted from the salary, negative, with its currency, e.g. CHF-265.00",
  ),
});

const PayslipSchema = z.strictObject({
  employee: z.strictObject({
    ...SelectEmployeesSchema.pick({
      firstName: true,
      lastName: true,
      socialInsuranceNumber: true,
      ...ADDRESS_FIELDS,
    }).shape,
    country: CountrySchema,
    iban: z
      .string()
      .nullable()
      .describe(
        "IBAN of the bank account the salary is paid to, formatted in groups of four, null without bank account",
      ),
  }),
  status: SelectPayslipsSchema.shape.status.describe(
    "Status of the payslip: draft, issued or paid",
  ),
  month: z
    .string()
    .nullable()
    .describe(
      "Month of the payslip, in the language of the document, e.g. March 2026, null when the payslip does not cover the whole month",
    ),
  startOn: z
    .string()
    .describe("First day of the payslip, formatted in the language of the document"),
  endOn: z.string().describe("Last day of the payslip, formatted in the language of the document"),
  currency: SelectPayslipsSchema.shape.currency,
  gross: PayslipAmountSchema.describe("Gross salary, the sum of the lines"),
  totalDeductions: PayslipAmountSchema.describe("Sum of the deductions, negative"),
  net: PayslipAmountSchema.describe("Net salary, the gross salary minus the deductions"),
  toPay: PayslipAmountSchema.describe("Amount to pay, the net salary plus the other lines"),
  lines: z.array(PayslipLineSchema).describe("Lines counting in the gross salary"),
  deductions: z
    .array(PayslipDeductionSchema)
    .describe("Contributions deducted from the salary of the employee"),
  otherLines: z
    .array(PayslipLineSchema)
    .describe("Lines outside the gross salary, e.g. the expenses"),
});

export const PayslipTemplateDataSchema = z.strictObject({
  nullish: z.strictObject({
    organization: z.strictObject({
      name: SelectOrganizationsSchema.shape.name.describe(
        "Name of the organization issuing the payslip",
      ),
      ...InsertOrganizationsSchema.pick({
        ...ADDRESS_FIELDS,
        email: true,
        phone: true,
        website: true,
      }).shape,
      country: CountrySchema,
    }),
    payslips: z.array(PayslipSchema).min(1).describe("The payslips to print, one per page"),
  }),
});

export type PayslipTemplateData = z.infer<typeof PayslipTemplateDataSchema>;
