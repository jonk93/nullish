import { baseCurrencySql } from "@usenullish/nullish-queries";
import type { Tx } from "@usenullish/nullish-db";
import {
  AccountType,
  castCurrencyValue,
  DbSchema,
  InvoiceJournalEntryType,
  SystemAccountPurpose,
  VatRemunerationMethod,
  VatType,
} from "@usenullish/nullish-schema/db";
import {
  eq,
  and,
  exists,
  gt,
  gte,
  inArray,
  isNull,
  isNotNull,
  lte,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgAsyncSelect } from "drizzle-orm/pg-core";
import * as z from "zod";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";

type VatPeriodArgs = { tx: Tx } & Pick<
  Records["Core"]["VatPeriods"]["Select"],
  "organizationId" | "startOn" | "endOn"
>;

const PostingsByVatResultSchema = z.strictObject({
  type: RecordsSchema.Core.VatSchema.SelectVatRatesSchema.shape.type,
  rate: RecordsSchema.Core.VatSchema.SelectVatRatesSchema.shape.rate,
  netRate: RecordsSchema.Core.VatSchema.SelectVatRatesSchema.shape.netRate,
  declarationBox: RecordsSchema.Core.VatSchema.SelectVatRatesSchema.shape.declarationBox,
  startOn: RecordsSchema.Core.VatSchema.SelectVatRatesSchema.shape.startOn,
  endOn: RecordsSchema.Core.VatSchema.SelectVatRatesSchema.shape.endOn,
  totalDebit: z.coerce.bigint(),
  totalCredit: z.coerce.bigint(),
});

const PostingsByVatResultsSchema = z.array(PostingsByVatResultSchema);

const postings = DbSchema.Ledger.Journal.PostingsSchema;
const journal = DbSchema.Ledger.Journal.JournalEntriesSchema;
const invoiceEntries = DbSchema.Billing.InvoiceJournal.InvoiceJournalEntriesSchema;
const invoices = DbSchema.Billing.Invoices.InvoicesSchema;
const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
const systemAccounts = DbSchema.Ledger.SystemAccounts.SystemAccountsSchema;
const rates = DbSchema.Core.Vat.VatRatesSchema;

const currencies = DbSchema.Core.Currencies.CurrenciesSchema;
const settings = DbSchema.Core.Accounting.AccountingSettingsSchema;

const withJournalCurrency = <T extends PgAsyncSelect>(query: T) =>
  query
    .innerJoin(journal, eq(postings.journalEntryId, journal.id))
    .innerJoin(currencies, eq(currencies.code, postings.currency))
    .innerJoin(settings, eq(settings.organizationId, journal.organizationId))
    .innerJoin(baseCurrencySql.table, eq(baseCurrencySql.table.code, settings.baseCurrency));

const baseCurrencyDebitSql = baseCurrencySql.sum({
  amount: postings.debit,
  exchangeRate: postings.exchangeRate,
});
const baseCurrencyCreditSql = baseCurrencySql.sum({
  amount: postings.credit,
  exchangeRate: postings.exchangeRate,
});

// The VAT rate of a posting of an invoice entry: a receivable carries the rate of its share of the invoice
// (an invoice has one share per VAT rate of its lines), without one it follows the rate of the invoice.
const invoicePostingVatRateIdSql = sql`COALESCE(${postings.vatRateId}, ${invoices.vatRateId})`;

const createSelect = (tx: Tx) =>
  withJournalCurrency(
    tx
      .select({
        type: rates.type,
        rate: rates.rate,
        netRate: rates.netRate,
        declarationBox: rates.declarationBox,
        startOn: rates.startOn,
        endOn: rates.endOn,
        totalDebit: castCurrencyValue(baseCurrencyDebitSql).as("total_debit"),
        totalCredit: castCurrencyValue(baseCurrencyCreditSql).as("total_credit"),
      })
      .from(postings)
      .$dynamic(),
  );

type PostingsByVatSelect = ReturnType<typeof createSelect>;

const joinPostingRate = (query: PostingsByVatSelect) =>
  query
    .innerJoin(accounts, eq(postings.accountId, accounts.id))
    .innerJoin(rates, eq(postings.vatRateId, rates.id));

const selectPostingsByVat = async ({
  tx,
  organizationId,
  startOn,
  endOn,
  join,
  where,
}: VatPeriodArgs & {
  join: (query: PostingsByVatSelect) => PgAsyncSelect;
  where?: SQL;
}) => {
  const query = createSelect(tx);

  const result = await join(query)
    .where(
      and(
        eq(journal.organizationId, organizationId),
        gte(journal.validOn, startOn),
        lte(journal.validOn, endOn),
        where,
      ),
    )
    .groupBy(
      rates.id,
      rates.type,
      rates.rate,
      rates.netRate,
      rates.declarationBox,
      rates.startOn,
      rates.endOn,
    );

  return PostingsByVatResultsSchema.parse(result);
};

/**
 * Retrieve the PURCHASES by querying the journal postings that match the period, booked on an expense or an
 * asset account (e.g. software), by VAT rate. The input tax accounts (e.g. 1170 and 1171) are skipped: they
 * are assets too, but contain the VAT of a purchase, which would be counted on top of its price.
 */
export const getVatDeclarationExpenses = (args: VatPeriodArgs) =>
  selectPostingsByVat({
    ...args,
    join: joinPostingRate,
    where: or(
      eq(accounts.type, AccountType.EXPENSE),
      and(
        eq(accounts.type, AccountType.ASSET),
        not(
          exists(
            args.tx
              .select({ id: systemAccounts.id })
              .from(systemAccounts)
              .where(
                and(
                  eq(systemAccounts.accountId, postings.accountId),
                  inArray(systemAccounts.purpose, [
                    SystemAccountPurpose.TAX_PRE_MATERIAL,
                    SystemAccountPurpose.TAX_PRE_INVESTMENT,
                  ]),
                ),
              ),
          ),
        ),
      ),
    ),
  });

/**
 * Retrieve the INPUT TAXES (Vorsteuer) of the effective method: the tax booked on the input tax accounts
 * (1170 materials and services, 1171 investments), by VAT rate. It covers the VAT lines the journal
 * generates for input tax and for acquisition tax, and the import tax paid to the customs (booked
 * directly on the input tax account with an import tax rate). The tax is the debits minus the credits.
 */
export const getVatDeclarationInputTaxes = (args: VatPeriodArgs) =>
  selectPostingsByVat({
    ...args,
    join: (query) =>
      query
        .innerJoin(
          systemAccounts,
          and(
            eq(systemAccounts.accountId, postings.accountId),
            inArray(systemAccounts.purpose, [
              SystemAccountPurpose.TAX_PRE_MATERIAL,
              SystemAccountPurpose.TAX_PRE_INVESTMENT,
            ]),
          ),
        )
        .innerJoin(rates, eq(postings.vatRateId, rates.id)),
    where: inArray(rates.type, [
      VatType.INPUT_TAX_MATERIALS,
      VatType.INPUT_TAX_INVESTMENTS,
      VatType.IMPORT_TAX_MATERIALS,
      VatType.IMPORT_TAX_INVESTMENTS,
      VatType.ACQUISITION_TAX_MATERIALS,
      VatType.ACQUISITION_TAX_INVESTMENTS,
    ]),
  });

/**
 * Retrieve NON-CONSIDERATIONS (donations, dividends, damages...) by querying the journal postings that match the period
 * and are booked on income accounts. Unlike the turnover, those are not necessarily invoiced (e.g. a donation received),
 * therefore every journal entry of the period is considered, linked to an invoice or not.
 */
export const getVatDeclarationNonConsiderations = (args: VatPeriodArgs) =>
  selectPostingsByVat({
    ...args,
    join: joinPostingRate,
    where: and(eq(accounts.type, AccountType.INCOME), eq(rates.type, VatType.NON_CONSIDERATION)),
  });

/**
 * Retrieve the MANUAL INCOMES: the turnover booked directly in the journal, e.g. a cash sale or an entry
 * migrated from the previous accounting tool, on income accounts with a net rate tax, a sales tax or a
 * non-taxable turnover rate. The entries of an invoice are excluded, they are counted with the invoice incomes.
 *
 * The line carrying the rate is the gross amount, VAT included. Its generated VAT lines are not counted:
 * the tax owed is booked on the tax due account, and the line moving it back from the income account
 * carries no rate.
 *
 * A manual sale is counted on the date of its entry with both remuneration methods, it is booked when it
 * is agreed and received.
 */
export const getVatDeclarationManualIncomes = (args: VatPeriodArgs) =>
  selectPostingsByVat({
    ...args,
    join: joinPostingRate,
    where: and(
      eq(accounts.type, AccountType.INCOME),
      inArray(rates.type, [
        VatType.NET_RATE_TAX,
        VatType.SALES_TAX_DUE,
        VatType.NON_TAXABLE_TURNOVER,
      ]),
      not(
        exists(
          args.tx
            .select({ id: invoiceEntries.id })
            .from(invoiceEntries)
            .where(eq(invoiceEntries.journalEntryId, journal.id)),
        ),
      ),
    ),
  });

// A charge can be posted to an asset. Only the debtor in the invoice currency records the
// receivable. A base-currency rounding posting on that account does not settle the invoice.
// Imported journals predate the system account mapping and keep their original asset accounts.
const joinReceivable = (query: PostingsByVatSelect) =>
  query
    .innerJoin(invoiceEntries, eq(invoiceEntries.journalEntryId, journal.id))
    .innerJoin(invoices, eq(invoiceEntries.invoiceId, invoices.id))
    .innerJoin(accounts, eq(postings.accountId, accounts.id))
    .leftJoin(systemAccounts, eq(postings.accountId, systemAccounts.accountId))
    .innerJoin(rates, eq(invoicePostingVatRateIdSql, rates.id));

const isReceivable = and(
  eq(postings.currency, invoices.currency),
  or(
    eq(systemAccounts.purpose, SystemAccountPurpose.DEBTOR),
    and(eq(journal.migrated, true), eq(accounts.type, AccountType.ASSET)),
  ),
);

// Only agreed turnover was declared before collection. Its write-off reduces the taxable
// base by the unpaid gross amount of each share.
export const getVatDeclarationBadDebts = (args: VatPeriodArgs) =>
  selectPostingsByVat({
    ...args,
    join: joinReceivable,
    where: and(isReceivable, eq(invoiceEntries.type, InvoiceJournalEntryType.UNCOLLECTIBLE)),
  });

const invoiceTurnover = (remunerationMethod: VatRemunerationMethod) => {
  const { OPEN, PAYMENT, VOID } = InvoiceJournalEntryType;
  const debit = gt(postings.debit, 0n);
  const credit = gt(postings.credit, 0n);

  // Agreed turnover follows the gross issue and its reversal. Received turnover follows
  // payments and set-offs (credited at issue and debited back on a void).
  return remunerationMethod === VatRemunerationMethod.AGREED
    ? or(and(eq(invoiceEntries.type, OPEN), debit), and(eq(invoiceEntries.type, VOID), credit))
    : or(
        and(inArray(invoiceEntries.type, [OPEN, PAYMENT]), credit),
        and(eq(invoiceEntries.type, VOID), debit),
      );
};

export const getVatDeclarationIncomes = ({
  remunerationMethod,
  ...args
}: VatPeriodArgs & { remunerationMethod: VatRemunerationMethod }) =>
  selectPostingsByVat({
    ...args,
    join: joinReceivable,
    where: and(isReceivable, invoiceTurnover(remunerationMethod)),
  });

// Keep each invoice share (or individual manual sale) with its own booked VAT until we
// check the rounding. A payment can realize VAT carried over from an earlier instalment.
export const getNetRateBookings = async ({
  tx,
  organizationId,
  startOn,
  endOn,
  remunerationMethod,
}: VatPeriodArgs & { remunerationMethod: VatRemunerationMethod }) => {
  const links = DbSchema.Ledger.PostingManualVatPostings.PostingManualVatPostingsSchema;
  const agreed = remunerationMethod === VatRemunerationMethod.AGREED;
  const invoice = isNotNull(invoiceEntries.invoiceId);
  const sale = and(
    isReceivable,
    or(
      invoiceTurnover(remunerationMethod),
      agreed ? eq(invoiceEntries.type, InvoiceJournalEntryType.UNCOLLECTIBLE) : undefined,
    ),
  );
  const manual = and(isNull(invoiceEntries.invoiceId), eq(accounts.type, AccountType.INCOME));
  const tax = and(
    eq(systemAccounts.purpose, SystemAccountPurpose.VAT_TAX_DUE),
    or(and(invoice, eq(postings.currency, invoices.currency)), isNotNull(links.postingId)),
  );
  const net = sql`(${postings.credit} - ${postings.debit})`;
  const sum = (amount: SQL) =>
    castCurrencyValue(baseCurrencySql.sum({ amount, exchangeRate: postings.exchangeRate }));

  return withJournalCurrency(
    tx
      .select({
        startOn: rates.startOn,
        netRate: rates.netRate,
        migrated: journal.migrated,
        invoiceId: invoiceEntries.invoiceId,
        foreign: sql<boolean>`bool_or(${postings.currency} <> ${baseCurrencySql.table.code})`,
        taxableBase: sum(
          sql`CASE WHEN ${sale} THEN ${agreed ? sql`-${net}` : net} WHEN ${manual} THEN ${net} ELSE 0 END`,
        ),
        taxAmount: sum(sql`CASE WHEN ${tax} THEN ${net} ELSE 0 END`),
      })
      .from(postings)
      .$dynamic(),
  )
    .leftJoin(invoiceEntries, eq(invoiceEntries.journalEntryId, journal.id))
    .leftJoin(invoices, eq(invoiceEntries.invoiceId, invoices.id))
    .innerJoin(accounts, eq(postings.accountId, accounts.id))
    .leftJoin(systemAccounts, eq(postings.accountId, systemAccounts.accountId))
    .leftJoin(links, eq(links.vatPostingId, postings.id))
    .innerJoin(rates, eq(invoicePostingVatRateIdSql, rates.id))
    .where(
      and(
        eq(journal.organizationId, organizationId),
        gte(journal.validOn, startOn),
        lte(journal.validOn, endOn),
        eq(rates.type, VatType.NET_RATE_TAX),
        or(sale, manual, tax),
      ),
    )
    .groupBy(
      rates.id,
      journal.id,
      invoiceEntries.invoiceId,
      sql`CASE WHEN ${invoice} THEN NULL ELSE COALESCE(${links.postingId},${postings.id}) END`,
    );
};
