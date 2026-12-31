import { beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { assertNonNullish } from "@usenullish/nullish-common";
import {
  InvoiceJournalEntryType,
  InvoiceLineType,
  InvoiceStatus,
  VatPaymentMethod,
  VatRemunerationMethod,
  VatType,
} from "@usenullish/nullish-schema/db";
import { EngineError } from "../../../../src/errors";
import { VoidInvoiceService } from "../../../../src/billing/services/invoices/invoice.void";
import { DbInvoiceSummaries } from "../../../../src/billing/composites/invoice-summaries";
import { DbVatRates } from "../../../../src/core/records/vat-rates";
import { VatDeclarationReport } from "../../../../src/core/reports/vat-declaration";
import { DbSchema } from "@usenullish/nullish-schema/db";
import {
  createClient,
  createDraftInvoice,
  createLine,
  resetDb,
  seedUsers,
  TEST_USER_ID,
} from "../../../_test-utils";
import {
  args,
  amountsOf,
  client,
  db,
  fundCredit,
  lines,
  open,
  pay,
  postingsOf,
  rateByCode,
  setUpOrg,
  vatRates,
  type Org,
} from "./_lines-fixtures";

const configured = () =>
  setUpOrg({
    paymentMethod: VatPaymentMethod.EFFECTIVE,
    remunerationMethod: VatRemunerationMethod.AGREED,
  });
const draft = async (org: Org) => {
  const invoiceId = await createDraftInvoice(db, {
    organizationId: org.orgId,
    clientId: org.clientId,
    issueOn: new Date("2026-01-06"),
    vatRateId: await rateByCode(org.orgId, "UN81"),
  });
  await createLine(db, invoiceId, "Work", { unitPrice: 10_000n });
  return invoiceId;
};
const offset = ({
  org,
  invoiceId,
  source,
  amount = 10_810n,
}: {
  org: Org;
  invoiceId: string;
  source?: string;
  amount?: bigint;
}) =>
  createLine(db, invoiceId, "Credit", {
    unitPrice: amount,
    accountId: org.liability,
    type: InvoiceLineType.SETOFF,
    setOffPostingId: source,
  });
const available = async (id: string) => {
  const response = await DbInvoiceSummaries.create(args(id)).find({ pKey: id });
  if (response.status === "error") throw response.err;
  return response.result?.availableCredits ?? [];
};
const cancel = (id: string) =>
  VoidInvoiceService.create(args(id)).void({ validOn: new Date("2026-01-09") });

beforeAll(async () => {
  await resetDb(db);
  await seedUsers(db);
});

describe("customer credit allocations", () => {
  test("rejects missing, wrong client and wrong currency sources", async () => {
    const org = await configured();
    const invoiceId = await draft(org);
    const other = { ...org, clientId: await createClient(db, org.orgId) };
    for (const source of [
      undefined,
      await fundCredit(other, 10_810n),
      await fundCredit(org, 10_810n, "EUR", 0.95),
    ]) {
      await expect(offset({ org, invoiceId, source })).rejects.toThrow();
    }
    expect(await available(invoiceId)).toHaveLength(0);
  });
  test("does not reserve a draft and serializes two issuers spending the same credit", async () => {
    const org = await configured();
    const source = await fundCredit(org, 10_810n);
    const first = await draft(org);
    const second = await draft(org);
    await offset({ org, invoiceId: first, source });
    expect(await available(first)).toEqual([]);
    expect(await available(second)).toMatchObject([{ postingId: source, remaining: 10_810n }]);
    await offset({ org, invoiceId: second, source });
    const results = await Promise.all([open(first), open(second)]);
    expect(results.map((r) => r.status).sort()).toEqual(["error", "success"]);
    const winner = results[0].status === "success" ? first : second;
    const loser = winner === first ? second : first;
    expect(await postingsOf(loser, InvoiceJournalEntryType.OPEN)).toEqual([]);
    expect((await amountsOf(winner)).balance).toEqual({ setOff: 10_810n, paid: 0n, remaining: 0n });
    const result = await cancel(winner);
    if (result.status === "error") throw result.err;
    expect(result.result.status).toBe(InvoiceStatus.VOID);
    const retry = await open(loser);
    if (retry.status === "error") throw retry.err;
    expect(retry.result.status).toBe(InvoiceStatus.PAID);
    expect(await postingsOf(loser, InvoiceJournalEntryType.PAYMENT)).toEqual([]);
  });
  test("can spend part of a real overpayment but cannot exceed it across several lines", async () => {
    const org = await configured();
    const original = await draft(org);
    expect((await open(original)).status).toBe("success");
    const paid = await pay({ invoiceId: original, amount: 15_810n, on: "2026-01-06" });
    if (paid.status === "error") throw paid.err;
    const id = await draft(org);
    const [credit] = await available(id);
    assertNonNullish(credit);
    expect(credit.remaining).toBe(5_000n);
    const apply = (invoiceId: string) =>
      offset({
        org: { ...org, liability: credit.accountId },
        invoiceId,
        source: credit.postingId,
        amount: 2_000n,
      });
    await apply(id);
    expect((await open(id)).status).toBe("success");
    const next = await draft(org);
    expect(await available(next)).toMatchObject([
      { postingId: credit.postingId, remaining: 3000n },
    ]);
    await apply(next);
    await apply(next);
    const result = await open(next);
    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.err).toBeInstanceOf(EngineError);
    expect((await pay({ invoiceId: id, amount: 8_810n, on: "2026-01-07" })).status).toBe("success");
    expect((await cancel(id)).status).toBe("error");
  });
  test("refuses debtor and VAT accounts as ordinary charge destinations", async () => {
    const org = await configured();
    for (const accountId of [org.receivable, org.taxDue, org.unrealizedVat]) {
      const id = await draft(org);
      await createLine(db, id, "Recovery", {
        accountId,
        vatRateId: await rateByCode(org.orgId, "SPE"),
        unitPrice: 3000n,
      });
      const result = await open(id);
      if (result.status === "success") throw new Error("Control account accepted");
      expect(result.err).toBeInstanceOf(EngineError);
    }
  });
  test("a concurrent set-off is included in both the summary and the opening entry", async () => {
    const org = await configured();
    const id = await draft(org);
    const source = await fundCredit(org, 3_000n);
    let opening: ReturnType<typeof open> | undefined;
    await db.transaction(async (tx) => {
      await tx.insert(lines).values({
        invoiceId: id,
        organizationId: org.orgId,
        type: InvoiceLineType.SETOFF,
        description: "Credit in flight",
        accountId: org.liability,
        setOffPostingId: source,
        quantity: 1,
        unitPrice: 3_000n,
      });
      const [connection] = await tx
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(lines)
        .limit(1);
      assertNonNullish(connection);
      opening = open(id);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const [row] =
          await client`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${connection.pid} = ANY(pg_blocking_pids(pid))) AS blocked`;
        if (row?.blocked) return;
        await Bun.sleep(20);
      }
      throw new Error("The opening transaction did not wait for the draft edit");
    });
    expect((await opening)?.status).toBe("success");
    const receivable = (await postingsOf(id, InvoiceJournalEntryType.OPEN))
      .filter(([account]) => account === org.receivable)
      .reduce((sum, [, debit, credit]) => sum + debit - credit, 0n);
    expect(receivable).toBe(7_810n);
    expect((await amountsOf(id)).balance.remaining).toBe(receivable);
  });
});

test("a line-only SSS rate cannot change a paid invoice or its VAT return", async () => {
  const org = await setUpOrg({
    paymentMethod: VatPaymentMethod.NET_RATE,
    remunerationMethod: VatRemunerationMethod.AGREED,
  });
  const [rate] = await db
    .insert(vatRates)
    .values({
      organizationId: org.orgId,
      code: "TEST81",
      type: VatType.NET_RATE_TAX,
      rate: 8.1,
      netRate: 6.2,
      startOn: new Date("2026-01-01"),
    })
    .returning();
  assertNonNullish(rate);
  const id = await createDraftInvoice(db, {
    organizationId: org.orgId,
    clientId: org.clientId,
    issueOn: new Date("2026-01-02"),
    vatRateId: null,
  });
  await createLine(db, id, "Service", { unitPrice: 100_000n, vatRateId: rate.id });
  expect((await open(id)).status).toBe("success");
  expect((await pay({ invoiceId: id, amount: 108_100n, on: "2026-03-02" })).status).toBe("success");
  const edit = await DbVatRates.create(args(id)).update({
    pKey: rate.id,
    values: { rate: 8.5, netRate: 6.5, version: rate.version },
  });
  expect(edit.status).toBe("error");
  const periods = DbSchema.Core.Vat.VatPeriodsSchema;
  const [period] = await db
    .select()
    .from(periods)
    .where(eq(periods.organizationId, org.orgId))
    .orderBy(periods.startOn);
  assertNonNullish(period);
  const report = await VatDeclarationReport.create({
    db: args(id).db,
    userId: TEST_USER_ID,
    organizationId: org.orgId,
  }).generate({ vatPeriodId: period.id });
  if (report.status === "error") throw report.err;
  expect([(await amountsOf(id)).balance.remaining, report.result.box399]).toEqual([0n, 6702n]);
});

test("a change to the debtor mapping cannot erase historical receipts", async () => {
  const org = await configured();
  const id = await draft(org);
  expect((await open(id)).status).toBe("success");
  expect((await pay({ invoiceId: id, amount: 5_000n, on: "2026-01-07" })).status).toBe("success");
  const control = DbSchema.Ledger.SystemAccounts.SystemAccountsSchema;
  const accounts = DbSchema.Ledger.Accounts.AccountsSchema;
  const rows = await db.select().from(accounts).where(eq(accounts.organizationId, org.orgId));
  const mapped = await db.select().from(control).where(eq(control.organizationId, org.orgId));
  const next = rows.find(
    (a) =>
      a.type === "asset" &&
      !mapped.some((m) => m.accountId === a.id) &&
      !rows.some((child) => child.parentId === a.id),
  );
  assertNonNullish(next);
  const error = await db
    .update(control)
    .set({ accountId: next.id })
    .where(eq(control.accountId, org.receivable))
    .catch((e: unknown) => e);
  expect(String((error as Error).cause)).toContain("Cannot remap");
  expect((await amountsOf(id)).balance.remaining).toBe(5_810n);
});
