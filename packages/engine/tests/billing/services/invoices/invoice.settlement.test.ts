import { beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { assertNonNullish } from "@usenullish/nullish-common";
import {
  DbSchema,
  InvoiceJournalEntryType,
  InvoiceLineType,
  InvoiceStatus,
  SystemAccountPurpose,
  VatPaymentMethod,
  VatRemunerationMethod,
  VatType,
} from "@usenullish/nullish-schema/db";
import { PayInvoiceService } from "../../../../src/billing/services/invoices/invoice.pay";
import { UncollectibleInvoiceService } from "../../../../src/billing/services/invoices/invoice.uncollectible";
import { VoidInvoiceService } from "../../../../src/billing/services/invoices/invoice.void";
import {
  createDraftInvoice,
  createLine,
  resetDb,
  seedUsers,
  systemAccountIdByPurpose,
} from "../../../_test-utils";
import {
  amountsOf,
  args,
  db,
  fundCredit,
  invoiceJournalEntries,
  journalPostings,
  open,
  type Org,
  pay,
  periods,
  postingsOf,
  rateByCode,
  setUpOrg,
  vatRates,
} from "./_lines-fixtures";

beforeAll(async () => {
  await resetDb(db);
  await seedUsers(db);
});

const effective = (remunerationMethod = VatRemunerationMethod.AGREED) =>
  setUpOrg({ remunerationMethod, paymentMethod: VatPaymentMethod.EFFECTIVE });

const writeOff = (invoiceId: string) =>
  UncollectibleInvoiceService.create(args(invoiceId)).writeOff({ validOn: new Date("2026-12-20") });

describe("foreign-currency settlements", () => {
  let org: Org;

  beforeAll(async () => {
    org = await effective();
  });

  const draft = async (owner = org) =>
    createDraftInvoice(db, {
      organizationId: owner.orgId,
      clientId: owner.clientId,
      issueOn: new Date("2026-01-10"),
      currency: "EUR",
      exchangeRate: 0.95,
      vatRateId: await rateByCode(owner.orgId, "UN81"),
    });

  const mixed = async () => {
    const id = await draft();
    await createLine(db, id, "Consulting", { unitPrice: 10_000n });
    await createLine(db, id, "Book", {
      unitPrice: 10_001n,
      vatRateId: await rateByCode(org.orgId, "UR26"),
    });
    return id;
  };

  const offset = async ({ id, amount, source }: { id: string; amount: bigint; source?: string }) =>
    createLine(db, id, "Credit", {
      type: InvoiceLineType.SETOFF,
      unitPrice: amount,
      accountId: org.liability,
      setOffPostingId: source ?? (await fundCredit(org, amount, "EUR", 0.95)),
    });

  const payEuro = ({
    id,
    amount,
    exchangeRate = 0.95,
  }: {
    id: string;
    amount: bigint;
    exchangeRate?: number;
  }) =>
    PayInvoiceService.create(args(id)).pay({
      amount,
      exchangeRate,
      currency: "EUR",
      validOn: new Date("2026-01-15"),
    });

  const balance = async ({
    id,
    accountId = org.receivable,
  }: {
    id: string;
    accountId?: string;
  }) => {
    const p = journalPostings;
    const [row] = await db
      .select({
        chf: sql<string>`sum(round((${p.debit} - ${p.credit}) * ${p.exchangeRate}))`.mapWith(
          BigInt,
        ),
        eur: sql<string>`sum(${p.debit} - ${p.credit}) filter (where ${p.currency} = 'EUR')`.mapWith(
          BigInt,
        ),
      })
      .from(p)
      .innerJoin(invoiceJournalEntries, eq(p.journalEntryId, invoiceJournalEntries.journalEntryId))
      .where(and(eq(invoiceJournalEntries.invoiceId, id), eq(p.accountId, accountId)));
    return row;
  };

  test("rounds the individual revenue accounts, then balances the opening in CHF", async () => {
    const id = await draft();
    await createLine(db, id, "Consulting", { unitPrice: 5_010n });
    await createLine(db, id, "Training", { unitPrice: 4_990n, accountId: org.otherIncome });
    expect((await open(id)).status).toBe("success");
    const rounding = await systemAccountIdByPurpose(db, {
      organizationId: org.orgId,
      purpose: SystemAccountPurpose.ROUNDING_DIFFERENCES,
    });
    expect(await postingsOf(id, InvoiceJournalEntryType.OPEN)).toContainEqual([
      rounding,
      1n,
      0n,
      null,
      null,
    ]);
    expect(await balance({ id })).toEqual({ eur: 10_810n, chf: 10_270n });
  });

  test.each(["pay", "write off"] as const)(
    "%s clears mixed rates valued at CHF 200.18 for EUR 210.71",
    async (action) => {
      const id = await mixed();
      expect((await open(id)).status).toBe("success");
      expect(await balance({ id })).toEqual({ eur: 21_071n, chf: 20_018n });
      const result = action === "pay" ? await payEuro({ id, amount: 21_071n }) : await writeOff(id);
      expect(result.status).toBe("success");
      expect(await balance({ id })).toEqual({ eur: 0n, chf: 0n });
    },
  );

  test("splits a credit over two rates and clears both after a partial payment", async () => {
    const id = await mixed();
    await offset({ id, amount: 3_511n });
    expect((await open(id)).status).toBe("success");
    expect((await payEuro({ id, amount: 8_411n })).status).toBe("success");
    expect((await amountsOf(id)).balance).toEqual({
      setOff: 3_511n,
      paid: 8_411n,
      remaining: 9_149n,
    });
    expect((await writeOff(id)).status).toBe("success");
    expect(await balance({ id })).toEqual({ eur: 0n, chf: 0n });
  });

  test("the last instalment clears the booked CHF cent without inflating the euro summary", async () => {
    const id = await draft();
    await createLine(db, id, "Consulting", { unitPrice: 10_000n });
    await offset({ id, amount: 3_511n });
    expect((await open(id)).status).toBe("success");
    expect(await payEuro({ id, amount: 7_299n })).toMatchObject({
      status: "success",
      result: { status: InvoiceStatus.PAID },
    });
    expect((await amountsOf(id)).balance).toEqual({ setOff: 3_511n, paid: 7_299n, remaining: 0n });
    expect(await balance({ id })).toEqual({ eur: 0n, chf: 0n });
  });

  test("partial set-offs clear the source at its own exchange rate", async () => {
    const source = await fundCredit(org, 10_810n, "EUR", 0.85);
    let cleared = 0n;
    const ids: string[] = [];
    for (const amount of [3_511n, 7_299n]) {
      const id = await draft();
      await createLine(db, id, "Consulting", { unitPrice: 10_000n });
      await offset({ id, amount, source });
      ids.push(id);
      expect((await open(id)).status).toBe("success");
      const liability = await balance({ id, accountId: org.liability });
      assertNonNullish(liability);
      cleared += liability.chf;
    }
    expect(cleared).toBe(9_189n);
    // Voiding the first allocation releases CHF 29.85, although the
    // original EUR 35.11 debit was CHF 29.84 before the next allocation.
    for (const id of ids) {
      const result = await VoidInvoiceService.create(args(id)).void({
        validOn: new Date("2026-01-20"),
      });
      expect(result.status).toBe("success");
      const liability = await balance({ id, accountId: org.liability });
      expect(liability).toEqual({ eur: 0n, chf: id === ids[0] ? -1n : 1n });
    }
  });

  test("received VAT clears at the invoice rate while excess cash belongs to the client", async () => {
    const owner = await effective(VatRemunerationMethod.RECEIVED);
    const id = await draft(owner);
    await createLine(db, id, "Consulting", { unitPrice: 10_000n });
    expect((await open(id)).status).toBe("success");
    expect((await payEuro({ id, amount: 3_511n, exchangeRate: 1.05 })).status).toBe("success");
    expect((await payEuro({ id, amount: 8_299n, exchangeRate: 1.05 })).status).toBe("success");
    for (const accountId of [owner.receivable, owner.unrealizedVat]) {
      expect(await balance({ id, accountId })).toEqual({ eur: 0n, chf: 0n });
    }
    const [credit] = await db
      .select()
      .from(journalPostings)
      .where(eq(journalPostings.clientId, owner.clientId));
    expect(credit).toMatchObject({ credit: 1_000n, vatRateId: null, currency: "EUR" });
  });
});

test("the previous year's method applies to shares on a payment, write-off and reversal", async () => {
  const org = await effective();
  const [year] = await db
    .insert(periods)
    .values({
      organizationId: org.orgId,
      startOn: new Date("2027-01-01"),
      endOn: new Date("2027-12-31"),
    })
    .returning();
  assertNonNullish(year);
  const methods = DbSchema.Core.Vat.VatMethodsSchema;
  const [next] = await db.select().from(methods).where(eq(methods.periodId, year.id));
  assertNonNullish(next);
  await db
    .update(methods)
    .set({ version: next.version, paymentMethod: VatPaymentMethod.NET_RATE })
    .where(eq(methods.periodId, year.id));

  const rate = await rateByCode(org.orgId, "UN81");
  for (const action of ["pay", "writeOff", "void"] as const) {
    const id = await createDraftInvoice(db, {
      organizationId: org.orgId,
      clientId: org.clientId,
      issueOn: new Date("2026-12-03"),
      vatRateId: null,
    });
    await createLine(db, id, "Service", { unitPrice: 100_000n, vatRateId: rate });
    expect((await open(id)).status).toBe("success");
    const validOn = new Date("2027-01-02");
    const result =
      action === "pay"
        ? await pay({ invoiceId: id, amount: 108_100n, on: "2027-01-02" })
        : action === "void"
          ? await VoidInvoiceService.create(args(id)).void({ validOn })
          : await UncollectibleInvoiceService.create(args(id)).writeOff({ validOn });
    expect(result.status).toBe("success");
  }
});

test("an agreed net-rate write-off reverses VAT only on the unpaid gross", async () => {
  const org = await setUpOrg({
    paymentMethod: VatPaymentMethod.NET_RATE,
    remunerationMethod: VatRemunerationMethod.AGREED,
  });
  const [rate] = await db
    .insert(vatRates)
    .values({
      organizationId: org.orgId,
      type: VatType.NET_RATE_TAX,
      code: "N62",
      rate: 8.1,
      netRate: 6.2,
      startOn: new Date("2026-01-01"),
    })
    .returning();
  assertNonNullish(rate);
  const id = await createDraftInvoice(db, {
    organizationId: org.orgId,
    clientId: org.clientId,
    vatRateId: rate.id,
  });
  await createLine(db, id, "Consulting", { unitPrice: 100_000n });
  expect((await open(id)).status).toBe("success");
  expect((await pay({ invoiceId: id, amount: 58_100n, on: "2026-01-02" })).status).toBe("success");
  expect((await writeOff(id)).status).toBe("success");
  const rows = await postingsOf(id, InvoiceJournalEntryType.UNCOLLECTIBLE);
  expect(rows).toContainEqual([org.taxDue, 3_100n, 0n, rate.id, null]);
  expect(rows).toContainEqual([org.badDebts, 46_900n, 0n, null, null]);
});
