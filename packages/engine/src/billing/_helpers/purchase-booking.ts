import { assertNonNullish, isNullish } from "@usenullish/nullish-common";
import type { DbUserContextArgs, Tx } from "@usenullish/nullish-db";
import { insertJournal } from "@usenullish/nullish-queries";
import { DbSchema, PurchaseStatus } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { eq, inArray } from "drizzle-orm";
import { VersionConflictError } from "../../errors";
import { getJournalEntry, listPostings } from "../../ledger/_helpers/journal";
import { UpdateJournalService } from "../../ledger/services/journal/journal.update";

type Purchase = Records["Billing"]["Purchases"]["Select"];
const { PurchasesSchema, PurchaseSettlementsSchema } = DbSchema.Billing.Purchases;
const { SelectPurchasesSchema } = RecordsSchema.Billing.PurchasesSchema;
type Booking = Pick<
  Purchase,
  | "supplier"
  | "description"
  | "issuedOn"
  | "amount"
  | "currency"
  | "exchangeRate"
  | "expenseAccountId"
  | "vatRateId"
  | "clearingAccountId"
>;

// The expense on the day of the document, against what is owed for it.
export const bookingPostings = ({
  supplier,
  description,
  amount,
  currency,
  exchangeRate,
  expenseAccountId,
  vatRateId,
  clearingAccountId,
}: Booking) => {
  const posting = {
    description: isNullish(description) ? supplier : `${supplier}, ${description}`,
    currency,
    exchangeRate,
  };

  return [
    {
      ...posting,
      accountId: expenseAccountId,
      vatRateId,
      debit: amount,
      credit: 0n,
    },
    {
      ...posting,
      accountId: clearingAccountId,
      vatRateId: null,
      debit: 0n,
      credit: amount,
    },
  ];
};

export const insertPurchase = async ({
  tx,
  values,
}: {
  tx: Tx;
  values: typeof PurchasesSchema.$inferInsert;
}): Promise<Purchase> => {
  const [row] = await tx.insert(PurchasesSchema).values(values).returning();
  return SelectPurchasesSchema.parse(row);
};

const save = async ({
  tx,
  id,
  changes,
}: {
  tx: Tx;
  id: Purchase["id"];
  changes: Partial<Purchase>;
}): Promise<Purchase> => {
  const [row] = await tx
    .update(PurchasesSchema)
    .set(changes)
    .where(eq(PurchasesSchema.id, id))
    .returning();
  return SelectPurchasesSchema.parse(row);
};

// Compare the actual booking fields. A change to a payment reference or due date
// must never regenerate VAT or touch a journal in a closed period.
const sameBooking = ({ purchase: a, next: b }: { purchase: Booking; next: Booking }) =>
  a.issuedOn.getTime() === b.issuedOn.getTime() &&
  a.amount === b.amount &&
  a.currency === b.currency &&
  a.exchangeRate === b.exchangeRate &&
  a.expenseAccountId === b.expenseAccountId &&
  a.clearingAccountId === b.clearingAccountId &&
  a.vatRateId === b.vatRateId &&
  a.supplier === b.supplier &&
  a.description === b.description;

export const correctBooking = async ({
  tx,
  db,
  userId,
  purchase,
  next,
  settled,
}: DbUserContextArgs & {
  tx: Tx;
  purchase: Purchase;
  next: Purchase;
  settled: bigint;
}): Promise<Purchase> => {
  const rebook = !sameBooking({ purchase, next });
  if (
    !rebook &&
    next.paid === purchase.paid &&
    next.dueOn?.getTime() === purchase.dueOn?.getTime() &&
    next.paymentReference === purchase.paymentReference
  ) {
    return purchase;
  }
  if (next.version !== purchase.version) throw new VersionConflictError();
  const updated = await save({
    tx,
    id: purchase.id,
    changes: {
      version: purchase.version,
      supplier: next.supplier,
      description: next.description,
      issuedOn: next.issuedOn,
      dueOn: next.dueOn,
      paid: next.paid,
      amount: next.amount,
      currency: next.currency,
      exchangeRate: next.exchangeRate,
      expenseAccountId: next.expenseAccountId,
      vatRateId: next.vatRateId,
      clearingAccountId: next.clearingAccountId,
      paymentReference: next.paymentReference,
      status: next.amount === settled ? PurchaseStatus.SETTLED : PurchaseStatus.OPEN,
    },
  });
  if (rebook) {
    const journalId = purchase.journalEntryId;
    const { version, reference } = await getJournalEntry({ tx, journalId });
    await UpdateJournalService.create({ db, userId, journalId }).__updateInTx__({
      tx,
      values: {
        entry: { validOn: updated.issuedOn, reference, version },
        postings: bookingPostings(updated),
      },
    });
  }
  return updated;
};

// Reverse the exact original accounts and tax lines, even if the organization's
// VAT settings have since changed. Assign IDs before insertion to preserve links.
export const reverseBooking = async ({
  tx,
  purchase,
}: {
  tx: Tx;
  purchase: Purchase;
}): Promise<Purchase> => {
  const { organizationId, journalEntryId, issuedOn } = purchase;
  const postings = await listPostings({ tx, journalId: journalEntryId });
  const ids = new Map(postings.map(({ id }) => [id, crypto.randomUUID()]));
  const reverseId = (id: string) => {
    const target = ids.get(id);
    assertNonNullish(target);
    return target;
  };
  const { entry } = await insertJournal({
    tx,
    values: {
      entry: { organizationId, validOn: issuedOn, reference: null },
      postings: postings.map(
        ({ id, accountId, description, currency, exchangeRate, vatRateId, debit, credit }) => ({
          id: reverseId(id),
          accountId,
          description,
          currency,
          exchangeRate,
          vatRateId,
          debit: credit,
          credit: debit,
        }),
      ),
    },
  });
  const links = DbSchema.Ledger.PostingManualVatPostings.PostingManualVatPostingsSchema;
  const originals = await tx
    .select()
    .from(links)
    .where(inArray(links.postingId, [...ids.keys()]));
  if (originals.length > 0) {
    await tx.insert(links).values(
      originals.map(({ postingId, vatPostingId }) => ({
        organizationId,
        postingId: reverseId(postingId),
        vatPostingId: reverseId(vatPostingId),
      })),
    );
  }
  return save({
    tx,
    id: purchase.id,
    changes: { status: PurchaseStatus.VOID, voidJournalEntryId: entry.id },
  });
};

export const recordSettlements = async ({
  tx,
  organizationId,
  movementId,
  settlements,
}: {
  tx: Tx;
  organizationId: string;
  movementId: string;
  settlements: { purchase: Purchase; part: bigint; remaining: bigint }[];
}) => {
  await tx.insert(PurchaseSettlementsSchema).values(
    settlements.map(({ purchase, part }) => ({
      organizationId,
      purchaseId: purchase.id,
      movementId,
      amount: part,
    })),
  );
  // Partial payments also advance the version an editor or a settlement preview saw.
  const groups = Map.groupBy(settlements, ({ part, remaining }) =>
    part === remaining ? PurchaseStatus.SETTLED : PurchaseStatus.OPEN,
  );
  for (const [status, group] of groups) {
    const ids = group.map(({ purchase }) => purchase.id);
    await tx.update(PurchasesSchema).set({ status }).where(inArray(PurchasesSchema.id, ids));
  }
};
