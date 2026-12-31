import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { SQL as BunSQL } from "bun";
import { assertNonNullish } from "@usenullish/nullish-common";
import {
  AccountType,
  DbSchema,
  EXCHANGE_RATE_ONE,
  InvoiceJournalEntryType,
  InvoiceLineType,
  InvoiceStatus,
  SystemAccountPurpose,
  VatPaymentMethod,
  VatRemunerationMethod,
  VatType,
} from "@usenullish/nullish-schema/db";
import { envDbUrl } from "@usenullish/nullish-env";
import type { InvoiceServiceArgs } from "../../../../src/billing/services/invoices/_invoice";
import { OpenInvoiceService } from "../../../../src/billing/services/invoices/invoice.open";
import { PayInvoiceService } from "../../../../src/billing/services/invoices/invoice.pay";
import { VoidInvoiceService } from "../../../../src/billing/services/invoices/invoice.void";
import { UncollectibleInvoiceService } from "../../../../src/billing/services/invoices/invoice.uncollectible";
import { CopyInvoiceService } from "../../../../src/billing/services/invoices/invoice.copy";
import { loadInvoiceSummaries } from "../../../../src/billing/_helpers/invoice-summaries";
import { getInvoice } from "../../../../src/billing/_helpers/invoices";
import { getVatDeclarationIncomes } from "../../../../src/core/_helpers/vat-declaration";
import {
  createClient,
  createDraftInvoice,
  createLine,
  createOrganization,
  createVatSettings,
  leafAccountId,
  resetDb,
  seedUsers,
  systemAccountIdByPurpose,
  TEST_USER_ID,
  vatRateIdByCode,
} from "../../../_test-utils";

const periods = DbSchema.Ledger.Periods.PeriodsSchema;
const lines = DbSchema.Billing.Invoices.LinesSchema;
const invoiceJournalEntries = DbSchema.Billing.InvoiceJournal.InvoiceJournalEntriesSchema;
const journalPostings = DbSchema.Ledger.Journal.PostingsSchema;
const vatRates = DbSchema.Core.Vat.VatRatesSchema;

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

const args = (invoiceId: string): InvoiceServiceArgs => ({
  db: db as unknown as InvoiceServiceArgs["db"],
  userId: TEST_USER_ID,
  invoiceId: invoiceId as InvoiceServiceArgs["invoiceId"],
});

const open = (invoiceId: string) => OpenInvoiceService.create(args(invoiceId)).open();

const pay = ({ invoiceId, amount, on }: { invoiceId: string; amount: bigint; on: string }) =>
  PayInvoiceService.create(args(invoiceId)).pay({
    amount,
    currency: "CHF",
    exchangeRate: EXCHANGE_RATE_ONE,
    validOn: new Date(on),
  });

// The postings of the entries of an invoice, as [account, debit, credit, VAT rate, description]
type Row = [string, bigint, bigint, string | null, string | null];

const postingsOf = async (invoiceId: string, type: InvoiceJournalEntryType): Promise<Row[]> => {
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
const sorted = (rows: Row[]): Row[] => rows.toSorted((a, b) => `${a}`.localeCompare(`${b}`));

const expectPostings = (actual: Row[], expected: Row[]) => {
  expect(sorted(actual)).toEqual(sorted(expected));
};

const amountsOf = (invoiceId: string) =>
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

const incomes = ({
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

interface Org {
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

const setUpOrg = async ({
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
    liability: await leafAccountId(db, orgId, AccountType.LIABILITY),
    taxDue: await account(SystemAccountPurpose.VAT_TAX_DUE),
    unrealizedVat: await account(SystemAccountPurpose.VAT_REMUNERATION_RECEIVED),
    bank: await account(SystemAccountPurpose.BANK_ACCOUNT),
    badDebts: await account(SystemAccountPurpose.BAD_DEBTS),
  };
};

const rateByCode = (organizationId: string, code: string) =>
  vatRateIdByCode(db, { organizationId, code });

afterAll(async () => {
  await client.close();
});

describe("invoice lines with their own VAT rate, account and set-offs", () => {
  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  describe("effective method, agreed", () => {
    let org: Org;
    let standard: string;
    let reduced: string;
    let exempt: string;
    let nonConsideration: string;

    beforeAll(async () => {
      org = await setUpOrg({
        remunerationMethod: VatRemunerationMethod.AGREED,
        paymentMethod: VatPaymentMethod.EFFECTIVE,
      });
      standard = await rateByCode(org.orgId, "UN81");
      reduced = await rateByCode(org.orgId, "UR26");
      exempt = await rateByCode(org.orgId, "CEX");
      nonConsideration = await rateByCode(org.orgId, "SPE");
    });

    const draft = (issueOn: string, vatRateId: string | null = standard) =>
      createDraftInvoice(db, {
        organizationId: org.orgId,
        clientId: org.clientId,
        issueOn: new Date(issueOn),
        vatRateId,
      });

    test("books one share per VAT rate, each with its turnover, VAT and receivable", async () => {
      const invoiceId = await draft("2026-01-10");
      await createLine(db, invoiceId, "Consulting", { unitPrice: 100_000n });
      await createLine(db, invoiceId, "Book", { unitPrice: 50_000n, vatRateId: reduced });
      await createLine(db, invoiceId, "Export", { unitPrice: 20_000n, vatRateId: exempt });

      const result = await open(invoiceId);
      expect(result.status).toBe("success");

      expectPostings(await postingsOf(invoiceId, InvoiceJournalEntryType.OPEN), [
        [org.income, 0n, 100_000n, standard, null],
        [org.taxDue, 0n, 8_100n, null, null],
        [org.receivable, 108_100n, 0n, null, null],
        [org.income, 0n, 50_000n, reduced, null],
        [org.taxDue, 0n, 1_300n, reduced, null],
        [org.receivable, 51_300n, 0n, reduced, null],
        [org.income, 0n, 20_000n, exempt, null],
        [org.receivable, 20_000n, 0n, exempt, null],
      ]);

      const { totals, shares, balance } = await amountsOf(invoiceId);
      expect(totals).toEqual({
        roundingDifference: 0n,
        subtotal: 170_000n,
        vat: 9_400n,
        total: 179_400n,
      });
      expect(shares).toEqual([
        { vatRateId: standard, subtotal: 100_000n, vat: 8_100n, total: 108_100n },
        { vatRateId: reduced, subtotal: 50_000n, vat: 1_300n, total: 51_300n },
        { vatRateId: exempt, subtotal: 20_000n, vat: 0n, total: 20_000n },
      ]);
      expect(balance).toEqual({ setOff: 0n, paid: 0n, remaining: 179_400n });
    });

    test("declares the turnover of each share at its own rate", async () => {
      expect(
        await incomes({
          organizationId: org.orgId,
          remunerationMethod: VatRemunerationMethod.AGREED,
          startOn: "2026-01-01",
          endOn: "2026-01-31",
        }),
      ).toEqual([
        { rate: 8.1, totalDebit: 108_100n, totalCredit: 0n },
        { rate: 2.6, totalDebit: 51_300n, totalCredit: 0n },
        { rate: 0, totalDebit: 20_000n, totalCredit: 0n },
      ]);
    });

    test("books a line on its own account, of any type", async () => {
      const invoiceId = await draft("2026-02-10");
      await createLine(db, invoiceId, "Consulting", { unitPrice: 100_000n });
      await createLine(db, invoiceId, "Licence", {
        unitPrice: 40_000n,
        accountId: org.otherIncome,
      });
      // A deposit passed on: no turnover, booked on the balance sheet
      await createLine(db, invoiceId, "Deposit passed on", {
        unitPrice: 30_000n,
        vatRateId: nonConsideration,
        accountId: org.liability,
      });

      const result = await open(invoiceId);
      expect(result.status).toBe("success");

      expectPostings(await postingsOf(invoiceId, InvoiceJournalEntryType.OPEN), [
        [org.income, 0n, 100_000n, standard, null],
        [org.otherIncome, 0n, 40_000n, standard, null],
        [org.taxDue, 0n, 11_340n, null, null],
        [org.receivable, 151_340n, 0n, null, null],
        [org.liability, 0n, 30_000n, nonConsideration, null],
        [org.receivable, 30_000n, 0n, nonConsideration, null],
      ]);
    });

    test("refuses a non-consideration as the rate of the invoice", async () => {
      const invoiceId = await draft("2026-02-11", nonConsideration);
      await createLine(db, invoiceId, "Donation", { unitPrice: 10_000n });

      expect((await open(invoiceId)).status).toBe("error");
    });

    test("charges the lines without a rate without VAT when the invoice has none", async () => {
      const invoiceId = await draft("2026-02-12", null);
      await createLine(db, invoiceId, "Consulting", { unitPrice: 100_000n, vatRateId: standard });
      await createLine(db, invoiceId, "Outside VAT", { unitPrice: 5_000n });

      expect((await open(invoiceId)).status).toBe("success");

      expectPostings(await postingsOf(invoiceId, InvoiceJournalEntryType.OPEN), [
        [org.income, 0n, 100_000n, standard, null],
        [org.taxDue, 0n, 8_100n, standard, null],
        [org.receivable, 108_100n, 0n, standard, null],
        [org.income, 0n, 5_000n, null, null],
        [org.receivable, 5_000n, 0n, null, null],
      ]);
    });

    describe("set-offs", () => {
      // 2'000.00 + 8.1 % VAT = 2'162.00, minus 250.00 and 100.00 the client is owed = 1'812.00 to pay
      const example = async (issueOn: string): Promise<string> => {
        const invoiceId = await draft(issueOn);
        await createLine(db, invoiceId, "Consulting", { unitPrice: 200_000n });
        await createLine(db, invoiceId, "Advance payment", {
          type: InvoiceLineType.SETOFF,
          unitPrice: 25_000n,
          accountId: org.liability,
        });
        await createLine(db, invoiceId, "Credit of invoice 12", {
          type: InvoiceLineType.SETOFF,
          unitPrice: 10_000n,
          accountId: org.liability,
        });

        return invoiceId;
      };

      let invoiceId: string;

      test("settle the receivable after VAT, without a payment", async () => {
        invoiceId = await example("2026-03-10");

        const result = await open(invoiceId);
        expect(result.status).toBe("success");
        if (result.status !== "success") return;
        expect(result.result.status).toBe(InvoiceStatus.OPEN);

        expectPostings(await postingsOf(invoiceId, InvoiceJournalEntryType.OPEN), [
          [org.income, 0n, 200_000n, standard, null],
          [org.taxDue, 0n, 16_200n, null, null],
          [org.receivable, 216_200n, 0n, null, null],
          [org.receivable, 0n, 35_000n, null, null],
          [org.liability, 25_000n, 0n, null, "Advance payment"],
          [org.liability, 10_000n, 0n, null, "Credit of invoice 12"],
        ]);

        const { totals, balance } = await amountsOf(invoiceId);
        expect(totals.total).toBe(216_200n);
        expect(totals.vat).toBe(16_200n);
        expect(balance).toEqual({ setOff: 35_000n, paid: 0n, remaining: 181_200n });
      });

      test("leave the turnover declared in full", async () => {
        expect(
          await incomes({
            organizationId: org.orgId,
            remunerationMethod: VatRemunerationMethod.AGREED,
            startOn: "2026-03-01",
            endOn: "2026-03-31",
          }),
        ).toEqual([{ rate: 8.1, totalDebit: 216_200n, totalCredit: 0n }]);
      });

      test("the payment of the remaining amount pays the invoice", async () => {
        const partial = await pay({ invoiceId, amount: 81_200n, on: "2026-03-20" });
        expect(partial.status).toBe("success");
        if (partial.status !== "success") return;
        expect(partial.result.status).toBe(InvoiceStatus.OPEN);

        const full = await pay({ invoiceId, amount: 100_000n, on: "2026-03-25" });
        expect(full.status).toBe("success");
        if (full.status !== "success") return;
        expect(full.result.status).toBe(InvoiceStatus.PAID);

        // gross = set-offs + cash received + outstanding
        const { totals, balance } = await amountsOf(invoiceId);
        expect(balance).toEqual({ setOff: 35_000n, paid: 181_200n, remaining: 0n });
        expect(totals.total).toBe(balance.setOff + balance.paid + balance.remaining);
      });

      test("a payment beyond the remaining amount is an overpayment", async () => {
        const overpaid = await example("2026-03-11");
        await open(overpaid);

        const result = await pay({ invoiceId: overpaid, amount: 181_300n, on: "2026-03-26" });
        expect(result.status).toBe("success");

        const postings = await postingsOf(overpaid, InvoiceJournalEntryType.PAYMENT);
        expect(postings).toContainEqual([org.receivable, 0n, 181_200n, null, null]);
        expect(postings).toContainEqual([org.bank, 181_300n, 0n, null, null]);
      });

      test("are taken back when the invoice is voided", async () => {
        const voided = await example("2026-04-10");
        await open(voided);

        const result = await VoidInvoiceService.create(args(voided)).void({
          validOn: new Date("2026-04-20"),
        });
        expect(result.status).toBe("success");

        expectPostings(await postingsOf(voided, InvoiceJournalEntryType.VOID), [
          [org.income, 200_000n, 0n, standard, null],
          [org.taxDue, 16_200n, 0n, null, null],
          [org.receivable, 0n, 216_200n, null, null],
          [org.receivable, 35_000n, 0n, null, null],
          [org.liability, 0n, 25_000n, null, null],
          [org.liability, 0n, 10_000n, null, null],
        ]);

        expect(
          await incomes({
            organizationId: org.orgId,
            remunerationMethod: VatRemunerationMethod.AGREED,
            startOn: "2026-04-01",
            endOn: "2026-04-30",
          }),
        ).toEqual([{ rate: 8.1, totalDebit: 216_200n, totalCredit: 216_200n }]);

        expect((await amountsOf(voided)).balance.remaining).toBe(0n);
      });

      test("only what remains to pay is written off", async () => {
        const lost = await example("2026-05-10");
        await open(lost);

        const result = await UncollectibleInvoiceService.create(args(lost)).writeOff({
          validOn: new Date("2026-05-20"),
        });
        expect(result.status).toBe("success");

        expectPostings(await postingsOf(lost, InvoiceJournalEntryType.UNCOLLECTIBLE), [
          [org.receivable, 0n, 181_200n, null, null],
          [org.badDebts, 181_200n, 0n, null, null],
        ]);
      });

      test("an invoice settled entirely by its set-offs is paid once opened", async () => {
        const settled = await draft("2026-06-10");
        await createLine(db, settled, "Consulting", { unitPrice: 100_000n });
        await createLine(db, settled, "Advance payment", {
          type: InvoiceLineType.SETOFF,
          unitPrice: 108_100n,
          accountId: org.liability,
        });

        const result = await open(settled);
        expect(result.status).toBe("success");
        if (result.status !== "success") return;
        expect(result.result.status).toBe(InvoiceStatus.PAID);

        expect((await amountsOf(settled)).balance).toEqual({
          setOff: 108_100n,
          paid: 0n,
          remaining: 0n,
        });
      });

      test("cannot exceed the total of the invoice", async () => {
        const exceeded = await draft("2026-06-11");
        await createLine(db, exceeded, "Consulting", { unitPrice: 100_000n });
        await createLine(db, exceeded, "Advance payment", {
          type: InvoiceLineType.SETOFF,
          unitPrice: 108_101n,
          accountId: org.liability,
        });

        const result = await open(exceeded);
        expect(result.status).toBe("error");
      });

      test("alone do not make an invoice", async () => {
        const empty = await draft("2026-06-12");
        await db.insert(lines).values({
          organizationId: org.orgId,
          invoiceId: empty,
          type: InvoiceLineType.SETOFF,
          description: "Advance payment",
          quantity: 1,
          unitPrice: 1000n,
          accountId: org.liability,
        });

        expect((await open(empty)).status).toBe("error");
      });

      test("are spread over the shares, as the payments and the write-off", async () => {
        const mixed = await draft("2026-07-10");
        await createLine(db, mixed, "Consulting", { unitPrice: 100_000n });
        await createLine(db, mixed, "Book", { unitPrice: 50_000n, vatRateId: reduced });
        await createLine(db, mixed, "Advance payment", {
          type: InvoiceLineType.SETOFF,
          unitPrice: 15_940n,
          accountId: org.liability,
        });
        await open(mixed);

        const opening = await postingsOf(mixed, InvoiceJournalEntryType.OPEN);
        expect(opening).toContainEqual([org.receivable, 0n, 10_810n, null, null]);
        expect(opening).toContainEqual([org.receivable, 0n, 5_130n, reduced, null]);

        // 143'460 remain: 97'290 at 8.1 % and 46'170 at 2.6 %. A third is paid.
        await pay({ invoiceId: mixed, amount: 47_820n, on: "2026-07-20" });

        expectPostings(await postingsOf(mixed, InvoiceJournalEntryType.PAYMENT), [
          [org.bank, 47_820n, 0n, null, null],
          [org.receivable, 0n, 32_430n, null, null],
          [org.receivable, 0n, 15_390n, reduced, null],
        ]);

        await UncollectibleInvoiceService.create(args(mixed)).writeOff({
          validOn: new Date("2026-07-25"),
        });

        expectPostings(await postingsOf(mixed, InvoiceJournalEntryType.UNCOLLECTIBLE), [
          [org.receivable, 0n, 64_860n, null, null],
          [org.receivable, 0n, 30_780n, reduced, null],
          [org.badDebts, 95_640n, 0n, null, null],
        ]);
      });
    });

    describe("rules", () => {
      const line = (invoiceId: string, values: Partial<typeof lines.$inferInsert>) =>
        db.transaction((tx) =>
          tx.insert(lines).values({
            organizationId: org.orgId,
            invoiceId,
            type: InvoiceLineType.ITEM,
            description: "Line",
            quantity: 1,
            unitPrice: 1000n,
            ...values,
          }),
        );

      let invoiceId: string;

      beforeAll(async () => {
        invoiceId = await draft("2026-08-10");
      });

      test("a set-off names the account it settles", async () => {
        expect(line(invoiceId, { type: InvoiceLineType.SETOFF })).rejects.toThrow();
      });

      test("a set-off settles a liability account", async () => {
        expect(
          line(invoiceId, { type: InvoiceLineType.SETOFF, accountId: org.income }),
        ).rejects.toThrow();
      });

      test("a set-off has no VAT rate", async () => {
        expect(
          line(invoiceId, {
            type: InvoiceLineType.SETOFF,
            accountId: org.liability,
            vatRateId: standard,
          }),
        ).rejects.toThrow();
      });

      test("the account and the VAT rate of a line belong to its organization", async () => {
        const other = await setUpOrg({
          remunerationMethod: VatRemunerationMethod.AGREED,
          paymentMethod: VatPaymentMethod.EFFECTIVE,
        });

        expect(line(invoiceId, { accountId: other.income })).rejects.toThrow();
        expect(
          line(invoiceId, { vatRateId: await rateByCode(other.orgId, "UN81") }),
        ).rejects.toThrow();
      });

      test("a copy keeps the VAT rate and the account of the lines, not the set-offs", async () => {
        const source = await draft("2026-08-11");
        await createLine(db, source, "Book", {
          unitPrice: 50_000n,
          vatRateId: reduced,
          accountId: org.otherIncome,
        });
        await createLine(db, source, "Advance payment", {
          type: InvoiceLineType.SETOFF,
          unitPrice: 1_000n,
          accountId: org.liability,
        });

        const result = await CopyInvoiceService.create(args(source)).copy({
          clientId: org.clientId,
          issueOn: new Date("2026-08-12"),
        });
        expect(result.status).toBe("success");
        if (result.status !== "success") return;

        const copied = await db.select().from(lines).where(eq(lines.invoiceId, result.result.id));
        expect(
          copied.map(({ type, vatRateId, accountId }) => ({ type, vatRateId, accountId })),
        ).toEqual([{ type: InvoiceLineType.ITEM, vatRateId: reduced, accountId: org.otherIncome }]);
      });
    });
  });

  describe("net rate method, received", () => {
    let org: Org;
    let standard: string;
    let reduced: string;

    beforeAll(async () => {
      org = await setUpOrg({
        remunerationMethod: VatRemunerationMethod.RECEIVED,
        paymentMethod: VatPaymentMethod.NET_RATE,
      });

      const rate = async (code: string, rate: number, netRate: number): Promise<string> => {
        const [row] = await db
          .insert(vatRates)
          .values({
            organizationId: org.orgId,
            code,
            type: VatType.NET_RATE_TAX,
            rate,
            netRate,
            startOn: new Date("2026-01-01"),
          })
          .returning();
        assertNonNullish(row);
        return row.id;
      };

      standard = await rate("TEST81", 8.1, 6.2);
      reduced = await rate("TEST26", 2.6, 0.6);
    });

    const draft = (issueOn: string) =>
      createDraftInvoice(db, {
        organizationId: org.orgId,
        clientId: org.clientId,
        issueOn: new Date(issueOn),
        vatRateId: standard,
      });

    let invoiceId: string;

    test("owes the net rate on the total, VAT included, whatever is set off", async () => {
      invoiceId = await draft("2026-01-10");
      await createLine(db, invoiceId, "Consulting", { unitPrice: 200_000n });
      await createLine(db, invoiceId, "Advance payment", {
        type: InvoiceLineType.SETOFF,
        unitPrice: 35_000n,
        accountId: org.liability,
      });

      expect((await open(invoiceId)).status).toBe("success");

      // 6.2 % of 2'162.00 = 134.04. The part of the 350.00 set off is owed right away, the rest once paid.
      expectPostings(await postingsOf(invoiceId, InvoiceJournalEntryType.OPEN), [
        [org.income, 0n, 202_796n, standard, null],
        [org.taxDue, 0n, 2_170n, null, null],
        [org.unrealizedVat, 0n, 11_234n, null, null],
        [org.receivable, 216_200n, 0n, null, null],
        [org.receivable, 0n, 35_000n, null, null],
        [org.liability, 35_000n, 0n, null, "Advance payment"],
      ]);
    });

    test("declares what the set-offs settle when the invoice is issued", async () => {
      expect(
        await incomes({
          organizationId: org.orgId,
          remunerationMethod: VatRemunerationMethod.RECEIVED,
          startOn: "2026-01-01",
          endOn: "2026-01-31",
        }),
      ).toEqual([{ rate: 8.1, totalDebit: 0n, totalCredit: 35_000n }]);
    });

    test("realizes the rest of the VAT with the payment", async () => {
      const result = await pay({ invoiceId, amount: 181_200n, on: "2026-02-10" });
      expect(result.status).toBe("success");
      if (result.status !== "success") return;
      expect(result.result.status).toBe(InvoiceStatus.PAID);

      expectPostings(await postingsOf(invoiceId, InvoiceJournalEntryType.PAYMENT), [
        [org.bank, 181_200n, 0n, null, null],
        [org.receivable, 0n, 181_200n, null, null],
        [org.unrealizedVat, 11_234n, 0n, standard, null],
        [org.taxDue, 0n, 11_234n, standard, null],
      ]);

      expect(
        await incomes({
          organizationId: org.orgId,
          remunerationMethod: VatRemunerationMethod.RECEIVED,
          startOn: "2026-02-01",
          endOn: "2026-02-28",
        }),
      ).toEqual([{ rate: 8.1, totalDebit: 0n, totalCredit: 181_200n }]);
    });

    test("takes back what the set-offs settled when the invoice is voided", async () => {
      const voided = await draft("2026-03-10");
      await createLine(db, voided, "Consulting", { unitPrice: 200_000n });
      await createLine(db, voided, "Advance payment", {
        type: InvoiceLineType.SETOFF,
        unitPrice: 35_000n,
        accountId: org.liability,
      });
      await open(voided);

      const result = await VoidInvoiceService.create(args(voided)).void({
        validOn: new Date("2026-04-10"),
      });
      expect(result.status).toBe("success");

      expect(
        await incomes({
          organizationId: org.orgId,
          remunerationMethod: VatRemunerationMethod.RECEIVED,
          startOn: "2026-04-01",
          endOn: "2026-04-30",
        }),
      ).toEqual([{ rate: 8.1, totalDebit: 35_000n, totalCredit: 0n }]);
    });

    test("applies the net rate of each line and realizes the VAT of each share with the payments", async () => {
      const mixed = await draft("2026-05-10");
      await createLine(db, mixed, "Consulting", { unitPrice: 100_000n });
      await createLine(db, mixed, "Book", { unitPrice: 50_000n, vatRateId: reduced });

      expect((await open(mixed)).status).toBe("success");

      // 6.2 % of 1'081.00 = 67.02 and 0.6 % of 513.00 = 3.08
      expectPostings(await postingsOf(mixed, InvoiceJournalEntryType.OPEN), [
        [org.income, 0n, 101_398n, standard, null],
        [org.unrealizedVat, 0n, 6_702n, null, null],
        [org.receivable, 108_100n, 0n, null, null],
        [org.income, 0n, 50_992n, reduced, null],
        [org.unrealizedVat, 0n, 308n, reduced, null],
        [org.receivable, 51_300n, 0n, reduced, null],
      ]);

      await pay({ invoiceId: mixed, amount: 79_700n, on: "2026-05-20" });

      expectPostings(await postingsOf(mixed, InvoiceJournalEntryType.PAYMENT), [
        [org.bank, 79_700n, 0n, null, null],
        [org.receivable, 0n, 54_050n, null, null],
        [org.receivable, 0n, 25_650n, reduced, null],
        [org.unrealizedVat, 3_351n, 0n, standard, null],
        [org.taxDue, 0n, 3_351n, standard, null],
        [org.unrealizedVat, 154n, 0n, reduced, null],
        [org.taxDue, 0n, 154n, reduced, null],
      ]);

      expect(
        await incomes({
          organizationId: org.orgId,
          remunerationMethod: VatRemunerationMethod.RECEIVED,
          startOn: "2026-05-01",
          endOn: "2026-05-31",
        }),
      ).toEqual([
        { rate: 8.1, totalDebit: 0n, totalCredit: 54_050n },
        { rate: 2.6, totalDebit: 0n, totalCredit: 25_650n },
      ]);

      const result = await pay({ invoiceId: mixed, amount: 79_700n, on: "2026-06-20" });
      expect(result.status).toBe("success");
      if (result.status !== "success") return;
      expect(result.result.status).toBe(InvoiceStatus.PAID);

      // Everything is realized once the invoice is paid
      const payments = await postingsOf(mixed, InvoiceJournalEntryType.PAYMENT);
      const realized = (vatRateId: string) =>
        payments
          .filter(([accountId, , , rate]) => accountId === org.taxDue && rate === vatRateId)
          .reduce((sum, [, , credit]) => sum + credit, 0n);
      expect(realized(standard)).toBe(6_702n);
      expect(realized(reduced)).toBe(308n);
    });
  });
});
