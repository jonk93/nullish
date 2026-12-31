import { expect } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { SQL as BunSQL } from "bun";
import { assertNonNullish } from "@usenullish/nullish-common";
import {
  AccountType,
  DbSchema,
  EXCHANGE_RATE_ONE,
  InvoiceJournalEntryType,
  SystemAccountPurpose,
  VatPaymentMethod,
  VatRemunerationMethod,
} from "@usenullish/nullish-schema/db";
import { envDbUrl } from "@usenullish/nullish-env";
import type { InvoiceServiceArgs } from "../../../../src/billing/services/invoices/_invoice";
import { OpenInvoiceService } from "../../../../src/billing/services/invoices/invoice.open";
import { PayInvoiceService } from "../../../../src/billing/services/invoices/invoice.pay";
import { loadInvoiceSummaries } from "../../../../src/billing/_helpers/invoice-summaries";
import { getInvoice } from "../../../../src/billing/_helpers/invoices";
import { getVatDeclarationIncomes } from "../../../../src/core/_helpers/vat-declaration";
import {
  createClient,
  createOrganization,
  createVatSettings,
  systemAccountIdByPurpose,
  TEST_USER_ID,
  vatRateIdByCode,
} from "../../../_test-utils";

export const periods = DbSchema.Ledger.Periods.PeriodsSchema;
export const lines = DbSchema.Billing.Invoices.LinesSchema;
export const invoiceJournalEntries = DbSchema.Billing.InvoiceJournal.InvoiceJournalEntriesSchema;
export const journalPostings = DbSchema.Ledger.Journal.PostingsSchema;
export const vatRates = DbSchema.Core.Vat.VatRatesSchema;

export const client = new BunSQL(envDbUrl());
export const db = drizzle({ client });

export const args = (invoiceId: string): InvoiceServiceArgs => ({
  db: db as unknown as InvoiceServiceArgs["db"],
  userId: TEST_USER_ID,
  invoiceId: invoiceId as InvoiceServiceArgs["invoiceId"],
});

export const open = (invoiceId: string) => OpenInvoiceService.create(args(invoiceId)).open();

export const pay = ({ invoiceId, amount, on }: { invoiceId: string; amount: bigint; on: string }) =>
  PayInvoiceService.create(args(invoiceId)).pay({
    amount,
    currency: "CHF",
    exchangeRate: EXCHANGE_RATE_ONE,
    validOn: new Date(on),
  });

// The postings of the entries of an invoice, as [account, debit, credit, VAT rate, description]
export type Row = [string, bigint, bigint, string | null, string | null];

export const postingsOf = async (
  invoiceId: string,
  type: InvoiceJournalEntryType,
): Promise<Row[]> => {
  const rows = await db
    .select({ posting: journalPostings })
    .from(invoiceJournalEntries)
    .innerJoin(
      journalPostings,
      eq(journalPostings.journalEntryId, invoiceJournalEntries.journalEntryId),
    )
    .where(
      and(eq(invoiceJournalEntries.invoiceId, invoiceId), eq(invoiceJournalEntries.type, type)),
    )
    .orderBy(asc(invoiceJournalEntries.createdAt));

  return rows.map(({ posting: { accountId, debit, credit, vatRateId, description } }) => [
    accountId,
    debit,
    credit,
    vatRateId,
    description,
  ]);
};

// Sorted, the order of the postings of an entry does not matter
export const sorted = (rows: Row[]): Row[] => rows.toSorted((a, b) => `${a}`.localeCompare(`${b}`));

export const expectPostings = (actual: Row[], expected: Row[]) => {
  expect(sorted(actual)).toEqual(sorted(expected));
};

export const amountsOf = (invoiceId: string) =>
  db.transaction(async (tx) => {
    const invoice = await getInvoice({ tx, id: invoiceId });
    const [summary] = await loadInvoiceSummaries({
      tx,
      organizationId: invoice.organizationId,
      invoices: [invoice],
    });
    assertNonNullish(summary);

    return summary.amounts;
  });

export const incomes = ({
  organizationId,
  remunerationMethod,
  startOn,
  endOn,
}: {
  organizationId: string;
  remunerationMethod: VatRemunerationMethod;
  startOn: string;
  endOn: string;
}) =>
  db.transaction(async (tx) => {
    const rows = await getVatDeclarationIncomes({
      tx,
      organizationId,
      remunerationMethod,
      startOn: new Date(startOn),
      endOn: new Date(endOn),
    });

    return rows
      .map(({ rate, totalDebit, totalCredit }) => ({ rate, totalDebit, totalCredit }))
      .toSorted((a, b) => b.rate - a.rate);
  });

export interface Org {
  orgId: string;
  clientId: string;
  receivable: string;
  income: string;
  otherIncome: string;
  liability: string;
  taxDue: string;
  unrealizedVat: string;
  bank: string;
  badDebts: string;
}

export const setUpOrg = async ({
  remunerationMethod,
  paymentMethod,
}: {
  remunerationMethod: VatRemunerationMethod;
  paymentMethod: VatPaymentMethod;
}): Promise<Org> => {
  const orgId = await createOrganization(db, TEST_USER_ID);
  await db.insert(periods).values({
    organizationId: orgId,
    startOn: new Date("2026-01-01"),
    endOn: new Date("2026-12-31"),
  });
  await createVatSettings(db, { organizationId: orgId, remunerationMethod, paymentMethod });

  const account = (purpose: SystemAccountPurpose) =>
    systemAccountIdByPurpose(db, { organizationId: orgId, purpose });

  const income = await account(SystemAccountPurpose.DEFAULT_INCOME);
  const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
  const incomeAccounts = await db
    .select({ id: accounts.id, parentId: accounts.parentId })
    .from(accounts)
    .where(and(eq(accounts.organizationId, orgId), eq(accounts.type, AccountType.INCOME)));
  const otherIncome = incomeAccounts.find(
    ({ id }) => id !== income && !incomeAccounts.some(({ parentId }) => parentId === id),
  );
  assertNonNullish(otherIncome);

  return {
    orgId,
    clientId: await createClient(db, orgId),
    receivable: await account(SystemAccountPurpose.DEBTOR),
    income,
    otherIncome: otherIncome.id,
    liability: await account(SystemAccountPurpose.CUSTOMER_CREDIT_BALANCE),
    taxDue: await account(SystemAccountPurpose.VAT_TAX_DUE),
    unrealizedVat: await account(SystemAccountPurpose.VAT_REMUNERATION_RECEIVED),
    bank: await account(SystemAccountPurpose.BANK_ACCOUNT),
    badDebts: await account(SystemAccountPurpose.BAD_DEBTS),
  };
};

export const rateByCode = (organizationId: string, code: string) =>
  vatRateIdByCode(db, { organizationId, code });

export const fundCredit = async (org: Org, amount: bigint, currency = "CHF", exchangeRate = 1) =>
  db.transaction(async (tx) => {
    const [entry] = await tx
      .insert(DbSchema.Ledger.Journal.JournalEntriesSchema)
      .values({
        organizationId: org.orgId,
        reference: "Customer credit",
        validOn: new Date("2026-01-01"),
      })
      .returning();
    assertNonNullish(entry);
    const common = { organizationId: org.orgId, journalEntryId: entry.id, currency, exchangeRate };
    const [credit] = await tx
      .insert(journalPostings)
      .values([
        { ...common, accountId: org.liability, clientId: org.clientId, credit: amount },
        { ...common, accountId: org.bank, debit: amount },
      ])
      .returning();
    assertNonNullish(credit);
    return credit.id;
  });
