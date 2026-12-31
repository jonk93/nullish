import type { Tx } from "@usenullish/nullish-db";
import { DbSchema, INVOICE_RESERVED_ACCOUNT_PURPOSES } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { and, asc, eq, inArray, lte, notInArray, sql } from "drizzle-orm";
import { EngineError } from "../../errors";
import { listAllLines } from "./lines";
import { computeLineAmount, type InvoiceBreakdown } from "./invoice-amounts";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type SetOff = InvoiceBreakdown["setOffs"][number];
type CreditArgs = { tx: Tx; invoice: Invoice };

const postings = DbSchema.Ledger.Journal.PostingsSchema;
const entries = DbSchema.Ledger.Journal.JournalEntriesSchema;
const system = DbSchema.Ledger.SystemAccounts.SystemAccountsSchema;

const credits = ({ tx, invoice, ids }: CreditArgs & { ids?: string[] }) =>
  tx
    .select({
      postingId: postings.id,
      accountId: postings.accountId,
      description: postings.description,
      number: entries.number,
      validOn: entries.validOn,
      exchangeRate: postings.exchangeRate,
      credit: postings.credit,
      used: sql<bigint>`billing.credit_used(${postings.id}, ${ids ? null : invoice.id})`.mapWith(
        BigInt,
      ),
    })
    .from(postings)
    .innerJoin(entries, eq(postings.journalEntryId, entries.id))
    .where(
      and(
        eq(postings.organizationId, invoice.organizationId),
        eq(postings.clientId, invoice.clientId),
        eq(postings.currency, invoice.currency),
        lte(entries.validOn, invoice.issueOn),
        ids ? inArray(postings.id, ids) : undefined,
        notInArray(
          postings.accountId,
          tx
            .select({ id: system.accountId })
            .from(system)
            .where(
              and(
                eq(system.organizationId, invoice.organizationId),
                inArray(system.purpose, [...INVOICE_RESERVED_ACCOUNT_PURPOSES]),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(entries.validOn), asc(entries.number), asc(postings.id));

export const availableCredits = async (args: CreditArgs) =>
  (await credits(args)).flatMap(({ credit, used, exchangeRate: _, ...source }) =>
    credit > used ? [{ ...source, remaining: credit - used }] : [],
  );

export type FundedBreakdown = Omit<InvoiceBreakdown, "setOffs"> & {
  setOffs: (SetOff & { accountId: string; settled: bigint; exchangeRate: number })[];
};

const priceCredits = async ({
  tx,
  invoice,
  offsets,
  reverse,
}: CreditArgs & { offsets: SetOff[]; reverse: boolean }): Promise<FundedBreakdown["setOffs"]> => {
  if (!offsets.length) return [];
  const ids = offsets.flatMap(({ setOffPostingId: id }) => (id ? [id] : []));
  // A waiting issuer must see the winner's allocations. Lock in stable order
  // first, then read usage in a fresh statement after acquiring the locks.
  await tx
    .select({ id: postings.id })
    .from(postings)
    .innerJoin(entries, eq(postings.journalEntryId, entries.id))
    .where(and(eq(postings.organizationId, invoice.organizationId), inArray(postings.id, ids)))
    .orderBy(asc(entries.id), asc(postings.id))
    .for("no key update");
  const sources = new Map(
    (await credits({ tx, invoice, ids })).map((source) => [source.postingId, source]),
  );
  return offsets.map((line) => {
    const source = line.setOffPostingId && sources.get(line.setOffPostingId);
    if (!source || source.accountId !== line.accountId) {
      throw new EngineError(
        "Select an existing credit of this client in the invoice currency, available on the issue date.",
      );
    }
    const before = source.used;
    source.used += reverse ? -line.amount : line.amount;
    if (source.used > source.credit || source.used < 0n) {
      throw new EngineError(
        `The set-offs exceed the available credit of journal entry ${source.number}.`,
      );
    }
    return {
      ...line,
      accountId: source.accountId,
      settled: reverse ? source.used : before,
      exchangeRate: source.exchangeRate,
    };
  });
};

export const fundSetOffs = async ({
  tx,
  invoice,
  breakdown,
}: CreditArgs & { breakdown: InvoiceBreakdown }): Promise<FundedBreakdown> => ({
  ...breakdown,
  setOffs: await priceCredits({ tx, invoice, offsets: breakdown.setOffs, reverse: false }),
});

export const reversingCredits = async ({ tx, invoice }: CreditArgs) => {
  const lines = await listAllLines({ tx, invoiceId: invoice.id });
  const offsets = lines.flatMap((line) =>
    line.setOffPostingId ? [{ ...line, amount: -computeLineAmount({ line }) }] : [],
  );
  return priceCredits({ tx, invoice, offsets, reverse: true });
};
