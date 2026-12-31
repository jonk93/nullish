import { expect } from "bun:test";
import { assertNonNullish } from "@usenullish/nullish-common";
import {
  type PostgresDbInstance,
  SystemAccountPurpose,
  VatPaymentMethod,
  VatRemunerationMethod,
} from "@usenullish/nullish-schema/db";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import {
  createClient,
  createDraftInvoice,
  createVatSettings,
  systemAccountIdByPurpose,
  vatRateIdByCode,
} from "../../../engine/tests/_test-utils";
import { createPeriod } from "./resources/_test-utils";

// Run the same wire-level scenario through REST and MCP, including credit discovery and rejection.
export const exerciseInvoiceSettlement = async ({
  db,
  organizationId,
  request,
}: {
  db: PostgresDbInstance;
  organizationId: string;
  request: (call: {
    name: string;
    path: string;
    args: Record<string, unknown>;
    reject?: boolean;
  }) => Promise<unknown>;
}) => {
  await createPeriod({ db, organizationId });
  await createVatSettings(db, {
    organizationId,
    remunerationMethod: VatRemunerationMethod.RECEIVED,
    paymentMethod: VatPaymentMethod.EFFECTIVE,
  });
  const clientId = await createClient(db, organizationId);
  const invoiceId = await createDraftInvoice(db, {
    organizationId,
    clientId,
    issueOn: new Date("2026-01-15"),
    vatRateId: await vatRateIdByCode(db, { organizationId, code: "UN81" }),
  });
  const reduced = await vatRateIdByCode(db, { organizationId, code: "UR26" });
  const account = (purpose: SystemAccountPurpose) =>
    systemAccountIdByPurpose(db, { organizationId, purpose });
  const accountId = await account(SystemAccountPurpose.CUSTOMER_CREDIT_BALANCE);
  const bank = await account(SystemAccountPurpose.BANK_ACCOUNT);
  const amounts = { currency: "CHF", exchangeRate: 1, vatRateId: null };
  const zero = { __bigint__: "0" };
  const advance = { __bigint__: "35000" };
  const { journalEntry } = ApiSchema.Journal.CreateJournalEntryResponseSchema.parse(
    await request({
      name: "create_journal_entry",
      path: `/organizations/${organizationId}/accounting/journal`,
      args: {
        organizationId,
        values: {
          entry: { validOn: { __date__: "2026-01-01" }, reference: "Advance" },
          postings: [
            { ...amounts, accountId: bank, debit: advance, credit: zero },
            {
              ...amounts,
              accountId,
              clientId,
              description: "Credit",
              debit: zero,
              credit: advance,
            },
          ],
        },
      },
    }),
  );
  const source = journalEntry.postings.find((posting) => posting.clientId === clientId);
  assertNonNullish(source);

  const summary = async () => {
    const { invoiceSummary } = ApiSchema.InvoiceSummaries.GetInvoiceSummaryResponseSchema.parse(
      await request({
        name: "get_invoice_summary",
        path: `/billing/invoice-summaries/${invoiceId}`,
        args: { id: invoiceId },
      }),
    );
    assertNonNullish(invoiceSummary);
    return invoiceSummary;
  };
  const [credit] = (await summary()).availableCredits ?? [];
  assertNonNullish(credit);
  expect(credit).toMatchObject({ accountId, postingId: source.id, remaining: 35000n });

  const path = `/billing/invoices/${invoiceId}`;
  const add = async (values: Record<string, unknown>) =>
    ApiSchema.Lines.CreateLineResponseSchema.parse(
      await request({
        name: "create_invoice_line",
        path: `${path}/lines`,
        args: { invoiceId, values: { quantity: 1, ...values } },
      }),
    ).line;
  const setOff = await add({
    type: "setoff",
    description: "Advance",
    unitPrice: advance,
    accountId: credit.accountId,
    setOffPostingId: credit.postingId,
  });
  expect(setOff.setOffPostingId).toBe(source.id);
  const open = { name: "open_invoice", path: `${path}/open`, args: { invoiceId } };
  await request({ ...open, reject: true });

  await add({ type: "item", description: "Consulting", unitPrice: { __bigint__: "100000" } });
  await add({
    type: "item",
    description: "Books",
    unitPrice: { __bigint__: "50000" },
    vatRateId: reduced,
    accountId: await account(SystemAccountPurpose.DEFAULT_INCOME),
  });
  expect((await summary()).availableCredits ?? []).toEqual([]);
  await request(open);
  await request({
    name: "pay_invoice",
    path: `${path}/pay`,
    args: {
      invoiceId,
      values: {
        amount: { __bigint__: "50000" },
        currency: "CHF",
        validOn: { __date__: "2026-01-20" },
      },
    },
  });
  const {
    amounts: { shares, totals, balance },
  } = await summary();
  expect(shares).toHaveLength(2);
  expect(totals).toMatchObject({ total: 159400n, vat: 9400n });
  expect(balance).toEqual({ setOff: 35000n, paid: 50000n, remaining: 74400n });
};
