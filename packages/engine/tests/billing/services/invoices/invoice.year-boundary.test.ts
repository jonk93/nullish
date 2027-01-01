import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { assertNonNullish } from "@usenullish/nullish-common";
import { InvoiceJournalEntryType, PeriodStatus } from "@usenullish/nullish-schema/db";
import { VoidInvoiceService } from "../../../../src/billing/services/invoices/invoice.void";
import {
  createClient,
  createDraftInvoice,
  createLine,
  createOrganization,
  readJournalEntry,
  resetDb,
  seedUsers,
  TEST_USER_ID,
} from "../../../_test-utils";
import { args, db, invoiceJournalEntries, open, periods, postingsOf } from "./_lines-fixtures";

beforeAll(async () => {
  await resetDb(db);
  await seedUsers(db);
});

afterEach(() => setSystemTime());

const prepare = async (issueOn: string) => {
  const organizationId = await createOrganization(db, TEST_USER_ID);
  const clientId = await createClient(db, organizationId);
  for (const year of [2026, 2027, 2028]) {
    await db
      .insert(periods)
      .values({
        organizationId,
        startOn: new Date(`${year}-01-01`),
        endOn: new Date(`${year}-12-31`),
      });
  }
  const invoiceId = await createDraftInvoice(db, {
    organizationId,
    clientId,
    issueOn: new Date(issueOn),
  });
  await createLine(db, invoiceId, "January services", { unitPrice: 10000n });
  return { organizationId, invoiceId };
};

const dateOf = async (invoiceId: string, type: InvoiceJournalEntryType) => {
  const [link] = await db
    .select()
    .from(invoiceJournalEntries)
    .where(
      and(eq(invoiceJournalEntries.invoiceId, invoiceId), eq(invoiceJournalEntries.type, type)),
    );
  assertNonNullish(link);
  return (await readJournalEntry(db, link.journalEntryId)).validOn;
};

describe("invoice year boundaries", () => {
  for (const [issueOn, on] of [
    ["2026-12-31", "2027-01-01"],
    ["2027-12-31", "2028-01-01"],
    ["2028-02-29", "2028-03-01"],
  ] as const) {
    test(`posts on ${issueOn} and reverses on ${on}`, async () => {
      const { invoiceId } = await prepare(issueOn);
      setSystemTime(new Date(on));
      expect((await open(invoiceId)).status).toBe("success");
      expect(await dateOf(invoiceId, InvoiceJournalEntryType.OPEN)).toEqual(new Date(issueOn));
      const result = await VoidInvoiceService.create(args(invoiceId)).void({ validOn: null });
      expect(result.status).toBe("success");
      expect(await dateOf(invoiceId, InvoiceJournalEntryType.VOID)).toEqual(new Date(on));
    });
  }
  test("rejects posting a December draft in a closed year even when January is open", async () => {
    const { organizationId, invoiceId } = await prepare("2026-12-31");
    await db
      .update(periods)
      .set({ status: PeriodStatus.CLOSED })
      .where(
        and(
          eq(periods.organizationId, organizationId),
          eq(periods.startOn, new Date("2026-01-01")),
        ),
      );
    setSystemTime(new Date("2027-01-01"));
    expect((await open(invoiceId)).status).toBe("error");
    expect(await postingsOf(invoiceId, InvoiceJournalEntryType.OPEN)).toHaveLength(0);
  });
});
