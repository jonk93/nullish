import { beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { insertJournal } from "@usenullish/nullish-queries";
import { assertNonNullish, type Result } from "@usenullish/nullish-common";
import {
  DbSchema,
  InvoiceJournalEntryType,
  InvoiceLineType,
  VatPaymentMethod,
  VatPeriodStatus,
  VatRemunerationMethod,
  VatType,
} from "@usenullish/nullish-schema/db";
import { VoidInvoiceService } from "../../../../src/billing/services/invoices/invoice.void";
import { DbVatPeriods } from "../../../../src/core/records/vat-periods";
import { VatDeclarationReport } from "../../../../src/core/reports/vat-declaration";
import { CreateJournalService } from "../../../../src/ledger/services/journal/journal.create";
import {
  createDraftInvoice,
  createLine,
  resetDb,
  seedUsers,
  TEST_USER_ID,
} from "../../../_test-utils";
import {
  args,
  db,
  fundCredit,
  invoiceJournalEntries,
  journalPostings,
  open,
  type Org,
  pay,
  rateByCode,
  setUpOrg,
  vatRates,
} from "./_lines-fixtures";

const vatPeriods = DbSchema.Core.Vat.VatPeriodsSchema;
const entries = DbSchema.Ledger.Journal.JournalEntriesSchema;
const context = { db, userId: TEST_USER_ID };

beforeAll(async () => {
  await resetDb(db);
  await seedUsers(db);
});

const success = <T>(result: Result<T>): T => {
  if (result.status === "error") throw result.err;
  return result.result;
};

const periodFor = async ({
  orgId,
  startOn = "2026-01-01",
}: {
  orgId: string;
  startOn?: string;
}) => {
  const [period] = await db
    .select()
    .from(vatPeriods)
    .where(and(eq(vatPeriods.organizationId, orgId), eq(vatPeriods.startOn, new Date(startOn))));
  assertNonNullish(period);
  return {
    declare: async () =>
      success(
        await VatDeclarationReport.create({ ...context, organizationId: orgId }).generate({
          vatPeriodId: period.id,
        }),
      ),
    close: () =>
      DbVatPeriods.create(context).update({
        pKey: period.id,
        values: { status: VatPeriodStatus.CLOSED, version: period.version },
      }),
    adjustments: () =>
      db
        .select({
          debit: journalPostings.debit,
          credit: journalPostings.credit,
          description: journalPostings.description,
          accountId: journalPostings.accountId,
        })
        .from(entries)
        .innerJoin(journalPostings, eq(entries.id, journalPostings.journalEntryId))
        .where(and(eq(entries.organizationId, orgId), eq(entries.validOn, period.endOn))),
  };
};

const draft = (org: Org) =>
  createDraftInvoice(db, {
    organizationId: org.orgId,
    clientId: org.clientId,
    issueOn: new Date("2026-01-03"),
    vatRateId: null,
  });

const setupNetRate = async (remunerationMethod: VatRemunerationMethod) => {
  const org = await setUpOrg({ paymentMethod: VatPaymentMethod.NET_RATE, remunerationMethod });
  const rate = async (netRate: number) => {
    const [row] = await db
      .insert(vatRates)
      .values({
        organizationId: org.orgId,
        code: `TEST${netRate}`,
        type: VatType.NET_RATE_TAX,
        rate: 8.1,
        netRate,
        startOn: new Date("2026-01-01"),
      })
      .returning();
    assertNonNullish(row);
    return row.id;
  };
  return { org, rate, period: await periodFor(org) };
};

const taxBalance = async (org: Org) => {
  const rows = await db
    .select()
    .from(journalPostings)
    .where(eq(journalPostings.accountId, org.taxDue));
  return rows.reduce((sum, row) => sum + row.credit - row.debit, 0n);
};

test("asset lines are neither receipts nor set-offs, including non-taxable turnover", async () => {
  const org = await setUpOrg({
    paymentMethod: VatPaymentMethod.EFFECTIVE,
    remunerationMethod: VatRemunerationMethod.RECEIVED,
  });
  const period = await periodFor(org);
  const invoiceId = await draft(org);
  for (const code of ["UN81", "CEX", "SPE"]) {
    await createLine(db, invoiceId, code, {
      unitPrice: 100_000n,
      accountId: org.bank,
      vatRateId: await rateByCode(org.orgId, code),
    });
  }
  success(await open(invoiceId));
  expect(await period.declare()).toMatchObject({ box200: 0n, box220: 0n, box399: 0n, box910: 0n });
  success(await pay({ invoiceId, amount: 308_100n, on: "2026-02-05" }));
  expect(await period.declare()).toMatchObject({
    box200: 200_000n,
    box220: 100_000n,
    box299: 100_000n,
    box399: 8_100n,
    box910: 0n,
  });
});

test("a later void reverses the full SSS on a set-off even when the base is negative", async () => {
  const { org, rate, period } = await setupNetRate(VatRemunerationMethod.RECEIVED);
  const invoiceId = await draft(org);
  await createLine(db, invoiceId, "Consulting", {
    unitPrice: 200_000n,
    vatRateId: await rate(6.2),
  });
  await createLine(db, invoiceId, "Deposit", {
    type: InvoiceLineType.SETOFF,
    unitPrice: 35_010n,
    accountId: org.liability,
    setOffPostingId: await fundCredit(org, 35_010n),
  });
  success(await open(invoiceId));
  expect(await period.declare()).toMatchObject({ box200: 35_010n, box399: 2_171n });
  success(await period.close());
  expect(await period.adjustments()).toHaveLength(0);
  success(
    await VoidInvoiceService.create(args(invoiceId)).void({ validOn: new Date("2026-07-02") }),
  );
  const second = await periodFor({ orgId: org.orgId, startOn: "2026-07-01" });
  expect(await second.declare()).toMatchObject({
    box200: -35_010n,
    box399: -2_171n,
    box510: 2_171n,
  });
  success(await second.close());
  expect(await second.adjustments()).toHaveLength(0);
  expect(await taxBalance(org)).toBe(0n);
});

test("closing posts opposite SSS adjustments per net rate once, without changing the declaration", async () => {
  const { org, rate, period } = await setupNetRate(VatRemunerationMethod.AGREED);
  const first = await rate(6.2);
  const second = await rate(3);
  for (let i = 0; i < 2; i++) {
    const invoiceId = await draft(org);
    await createLine(db, invoiceId, "Services", { unitPrice: 10_200n, vatRateId: first });
    await createLine(db, invoiceId, "Other", { unitPrice: 10_000n, vatRateId: second });
    success(await open(invoiceId));
  }
  const declaration = await period.declare();
  expect(declaration.box323).toContainEqual({
    rate: 6200n,
    taxableBase: 22_052n,
    taxAmount: 1_367n,
  });
  expect(declaration.box323).toContainEqual({ rate: 3000n, taxableBase: 21_620n, taxAmount: 649n });
  const results = await Promise.all([period.close(), period.close()]);
  expect(results.map(({ status }) => status).sort()).toEqual(["error", "success"]);
  const rows = await period.adjustments();
  expect(rows).toHaveLength(4);
  expect(rows).toContainEqual({
    accountId: org.taxDue,
    description: "VAT 323 · 6.2%",
    debit: 1n,
    credit: 0n,
  });
  expect(rows).toContainEqual({
    accountId: org.taxDue,
    description: "VAT 323 · 3%",
    debit: 0n,
    credit: 1n,
  });
  expect(await period.declare()).toEqual(declaration);
});

test("cash-basis SSS closing uses VAT actually realized by the partial payment", async () => {
  const { org, rate, period } = await setupNetRate(VatRemunerationMethod.RECEIVED);
  const invoiceId = await draft(org);
  await createLine(db, invoiceId, "Services", { unitPrice: 10_200n, vatRateId: await rate(6.2) });
  success(await open(invoiceId));
  success(await pay({ invoiceId, amount: 1_008n, on: "2026-02-05" }));
  expect(await taxBalance(org)).toBe(63n);
  expect((await period.declare()).box399).toBe(62n);
  success(await period.close());
  expect(await taxBalance(org)).toBe(62n);
});

test("manual sales contribute their generated SSS and unrelated VAT account movements are left alone", async () => {
  const { org, rate, period } = await setupNetRate(VatRemunerationMethod.AGREED);
  const vatRateId = await rate(6.2);
  const invoiceId = await draft(org);
  await createLine(db, invoiceId, "Services", { unitPrice: 10_200n, vatRateId });
  success(await open(invoiceId));
  const common = { currency: "CHF", exchangeRate: 1, description: null, vatRateId: null };
  success(
    await CreateJournalService.create({ ...context, organizationId: org.orgId }).create({
      values: {
        entry: { validOn: new Date("2026-02-05"), reference: "Booking" },
        postings: [
          { ...common, accountId: org.bank, debit: 11_026n, credit: 0n },
          { ...common, accountId: org.income, debit: 0n, credit: 11_026n, vatRateId },
          { ...common, accountId: org.taxDue, debit: 900n, credit: 0n },
          { ...common, accountId: org.bank, debit: 0n, credit: 900n },
        ],
      },
    }),
  );
  expect((await period.declare()).box399).toBe(1_367n);
  expect(await taxBalance(org)).toBe(1_368n - 900n);
  success(await period.close());
  expect(await taxBalance(org)).toBe(1_367n - 900n);
});

test("closing never plugs an unmatched tax balance with a rounding entry", async () => {
  const { org, rate, period } = await setupNetRate(VatRemunerationMethod.AGREED);
  const vatRateId = await rate(6.2);
  const invoiceId = await draft(org);
  const common = { currency: "CHF", exchangeRate: 1, vatRateId, description: null };
  await db.transaction(async (tx) => {
    const { entry } = await insertJournal({
      tx,
      values: {
        entry: {
          organizationId: org.orgId,
          validOn: new Date("2026-02-02"),
          reference: "Incomplete booking",
        },
        postings: [
          { ...common, accountId: org.receivable, debit: 108_100n, credit: 0n },
          { ...common, accountId: org.income, debit: 0n, credit: 108_100n },
        ],
      },
    });
    await tx.insert(invoiceJournalEntries).values({
      organizationId: org.orgId,
      invoiceId,
      journalEntryId: entry.id,
      type: InvoiceJournalEntryType.OPEN,
    });
  });
  expect((await period.declare()).box399).toBe(6_702n);
  success(await period.close());
  expect(await period.adjustments()).toHaveLength(0);
  expect(await taxBalance(org)).toBe(0n);
});
