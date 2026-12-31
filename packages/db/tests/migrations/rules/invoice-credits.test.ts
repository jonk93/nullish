import { SQL as BunSQL } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { envDbUrl } from "@usenullish/nullish-env";
import { assertNonNullish } from "@usenullish/nullish-common";
import {
  AccountType,
  InvoiceLineType,
  InvoiceStatus,
  VatDeclarationBox,
} from "@usenullish/nullish-schema/db";
import {
  causeMessage,
  createClient,
  createDraftInvoice,
  createOrganization,
  createPeriod,
  createVatRate,
  invoices,
  journalEntries,
  leafAccountId,
  lines,
  postings,
  resetDb,
  seedUsers,
  vatRates,
} from "../_test-utils";

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });
beforeAll(async () => {
  await resetDb(db);
  await seedUsers(db);
});
afterAll(async () => {
  await client.close();
});

const makeOrg = async () => {
  const organizationId = await createOrganization(db);
  const clientId = await createClient(db, organizationId);
  await createPeriod(db, organizationId, {
    startOn: new Date("2026-01-01"),
    endOn: new Date("2026-12-31"),
  });
  const accountId = await leafAccountId(db, organizationId, AccountType.LIABILITY);
  const bank = await leafAccountId(db, organizationId, AccountType.ASSET);
  const invoiceId = await createDraftInvoice(db, organizationId, clientId);
  const source = (owner: string) =>
    db.transaction(async (tx) => {
      const [entry] = await tx
        .insert(journalEntries)
        .values({ organizationId, validOn: new Date("2026-01-01"), reference: "Customer deposit" })
        .returning();
      assertNonNullish(entry);
      const common = { organizationId, journalEntryId: entry.id, currency: "CHF" };
      const [row] = await tx
        .insert(postings)
        .values([
          { ...common, accountId, clientId: owner, credit: 500n },
          { ...common, accountId: bank, debit: 500n },
        ])
        .returning();
      assertNonNullish(row);
      return row;
    });
  const line = {
    organizationId,
    invoiceId,
    description: "Settlement",
    type: InvoiceLineType.SETOFF,
    quantity: 1,
    unitPrice: 200n,
    accountId,
  };
  return { organizationId, invoiceId, clientId, source, line };
};

test("the client of a credit and the credit of a set-off belong to the same organization", async () => {
  const a = await makeOrg();
  const b = await makeOrg();
  const mismatch = await a.source(b.clientId).catch((error: unknown) => error);
  expect(causeMessage(mismatch)).toContain("client of this organization");
  const source = await a.source(a.clientId);
  const differentOrg = await db
    .insert(lines)
    .values({ ...b.line, setOffPostingId: source.id })
    .catch((e: unknown) => e);
  expect(causeMessage(differentOrg)).toContain("matching credit");
  const ordinary = await db
    .insert(lines)
    .values({ ...a.line, type: InvoiceLineType.ITEM, setOffPostingId: source.id })
    .catch((e: unknown) => e);
  expect(causeMessage(ordinary)).toContain("Only a set-off");
});

test("a linked credit cannot be reassigned or moved after use", async () => {
  const org = await makeOrg();
  const source = await org.source(org.clientId);
  await db.insert(lines).values({ ...org.line, setOffPostingId: source.id });
  await db
    .update(invoices)
    .set({ status: InvoiceStatus.OPEN })
    .where(eq(invoices.id, org.invoiceId));
  const owner = await createClient(db, org.organizationId);
  const reassign = await db
    .update(postings)
    .set({ clientId: owner })
    .where(eq(postings.id, source.id))
    .catch((e: unknown) => e);
  expect(causeMessage(reassign)).toContain("referenced by an invoice");
  const move = await db
    .update(journalEntries)
    .set({ validOn: new Date("2026-02-01") })
    .where(eq(journalEntries.id, source.journalEntryId))
    .catch((e: unknown) => e);
  expect(causeMessage(move)).toContain("invoiced customer credit");
});

test("an overridden rate cannot change the historical declaration box or rate period", async () => {
  const { organizationId, line } = await makeOrg();
  const vatRateId = await createVatRate(db, organizationId, { code: "EXPORT" });
  await db.insert(lines).values({ ...line, type: InvoiceLineType.ITEM, vatRateId });
  await db
    .update(vatRates)
    .set({ declarationBox: VatDeclarationBox.BOX_221 })
    .where(eq(vatRates.id, vatRateId));
  await db
    .update(invoices)
    .set({ status: InvoiceStatus.OPEN })
    .where(eq(invoices.id, line.invoiceId));
  for (const change of [
    { declarationBox: VatDeclarationBox.BOX_220 },
    { startOn: new Date("2023-01-01") },
  ]) {
    const edit = await db
      .update(vatRates)
      .set(change)
      .where(eq(vatRates.id, vatRateId))
      .catch((e: unknown) => e);
    expect(causeMessage(edit)).toContain("cannot be changed");
  }
});
