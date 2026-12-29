import { type Tx, selectMany } from "@usenullish/nullish-db";
import { castCurrencyValue, DbSchema, PurchaseStatus } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import type { LockStrength } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, getColumns, gte, inArray, ne, or, sql } from "drizzle-orm";
import { EngineError } from "../../errors";
import { ilikeContains } from "../../_query/helpers";
import { listJournalFiles } from "../../ledger/_helpers/journal-files";

type Purchase = Records["Billing"]["Purchases"]["Select"];
type PurchaseSummary = Services["Purchases"]["Summary"];

export class PurchaseNotFoundError extends EngineError {}
export class JournalEntryOfPurchaseError extends EngineError {}

const { PurchasesSchema, PurchaseSettlementsSchema } = DbSchema.Billing.Purchases;
const Schemas = RecordsSchema.Billing.PurchasesSchema;

export const getPurchase = async ({
  tx,
  id,
  lock,
}: {
  tx: Tx;
  id: Purchase["id"];
  lock?: LockStrength;
}): Promise<Purchase> => {
  const [purchase] = await selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: eq(PurchasesSchema.id, id),
    lock,
  });

  if (purchase === undefined) {
    throw new PurchaseNotFoundError("Purchase not found");
  }

  return purchase;
};

export const listPurchases = ({
  tx,
  organizationId,
  status,
  paid,
  search,
  limit = 50,
  offset = 0,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
} & Services["Purchases"]["List"]["Args"]): Promise<Purchase[]> =>
  selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: and(
      eq(PurchasesSchema.organizationId, organizationId),
      status === undefined ? undefined : eq(PurchasesSchema.status, status),
      paid === undefined ? undefined : eq(PurchasesSchema.paid, paid),
      search === undefined
        ? undefined
        : or(
            ilikeContains({ column: PurchasesSchema.supplier, value: search }),
            ilikeContains({ column: PurchasesSchema.description, value: search }),
            ilikeContains({ column: PurchasesSchema.paymentReference, value: search }),
          ),
    ),
    orderBy: [desc(PurchasesSchema.issuedOn), asc(PurchasesSchema.id)],
    pagination: { limit, offset },
  });

// The purchase a journal entry books or reverses, if any: such an entry follows its purchase.
export const findPurchaseOfJournalEntry = async ({
  tx,
  journalEntryId,
}: {
  tx: Tx;
  journalEntryId: Purchase["journalEntryId"];
}): Promise<Purchase | undefined> => {
  const [purchase] = await selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: or(
      eq(PurchasesSchema.journalEntryId, journalEntryId),
      eq(PurchasesSchema.voidJournalEntryId, journalEntryId),
    ),
  });

  return purchase;
};

// The journal changes the booking of a purchase only through its purchase.
export const assertJournalEntryNotOfPurchase = async (
  args: Parameters<typeof findPurchaseOfJournalEntry>[0],
): Promise<void> => {
  const purchase = await findPurchaseOfJournalEntry(args);

  if (purchase !== undefined) {
    throw new JournalEntryOfPurchaseError(
      `This journal entry books the purchase from ${purchase.supplier}: correct or void the purchase instead`,
    );
  }
};

const settledTotal = castCurrencyValue(sql`COALESCE(SUM(${PurchaseSettlementsSchema.amount}), 0)`);

export const settledAmount = async ({
  tx,
  purchaseId,
}: {
  tx: Tx;
  purchaseId: Purchase["id"];
}): Promise<bigint> => {
  const [row] = await tx
    .select({ settled: settledTotal })
    .from(PurchaseSettlementsSchema)
    .where(eq(PurchaseSettlementsSchema.purchaseId, purchaseId));
  return row?.settled ?? 0n;
};

const withBalance = ({ purchase, settled }: { purchase: Purchase; settled: bigint }) => ({
  purchase,
  settled,
  remaining: purchase.status === PurchaseStatus.VOID ? 0n : purchase.amount - settled,
});

export const lockPurchases = async ({
  tx,
  organizationId,
  purchaseIds,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
  purchaseIds: Purchase["id"][];
}) => {
  const purchases = await selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: and(
      eq(PurchasesSchema.organizationId, organizationId),
      inArray(PurchasesSchema.id, purchaseIds),
    ),
    orderBy: [asc(PurchasesSchema.id)],
    lock: "update",
  });

  if (purchases.length !== purchaseIds.length) {
    throw new PurchaseNotFoundError("Purchase not found");
  }

  // A concurrent payment can commit while we wait for the locks. Read its settlements in
  // a subsequent statement so that it is already visible to this transaction.
  const totals = await tx
    .select({ id: PurchaseSettlementsSchema.purchaseId, settled: settledTotal })
    .from(PurchaseSettlementsSchema)
    .where(inArray(PurchaseSettlementsSchema.purchaseId, purchaseIds))
    .groupBy(PurchaseSettlementsSchema.purchaseId);
  const paid = new Map(totals.map(({ id, settled }) => [id, settled]));
  return new Map(
    purchases.map((purchase) => [
      purchase.id,
      withBalance({ purchase, settled: paid.get(purchase.id) ?? 0n }),
    ]),
  );
};

const openIn = (organizationId: Purchase["organizationId"]) =>
  and(
    eq(PurchasesSchema.organizationId, organizationId),
    eq(PurchasesSchema.status, PurchaseStatus.OPEN),
  );

const settlementOfPurchase = eq(PurchaseSettlementsSchema.purchaseId, PurchasesSchema.id);

export const isUniqueOpenBalance = async ({
  tx,
  purchase,
  remaining,
}: {
  tx: Tx;
  purchase: Purchase;
  remaining: bigint;
}) => {
  const other = await tx
    .select({ id: PurchasesSchema.id })
    .from(PurchasesSchema)
    .leftJoin(PurchaseSettlementsSchema, settlementOfPurchase)
    .where(
      and(
        openIn(purchase.organizationId),
        ne(PurchasesSchema.id, purchase.id),
        eq(PurchasesSchema.currency, purchase.currency),
        gte(PurchasesSchema.amount, remaining),
      ),
    )
    .groupBy(PurchasesSchema.id)
    .having(sql`${PurchasesSchema.amount} - ${settledTotal} = ${remaining.toString()}`)
    .limit(1);
  return other.length === 0;
};

export const openPurchaseBalances = async ({
  tx,
  organizationId,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
}) => {
  const rows = await tx
    .select({ purchase: PurchasesSchema, settled: settledTotal })
    .from(PurchasesSchema)
    .leftJoin(PurchaseSettlementsSchema, settlementOfPurchase)
    .where(openIn(organizationId))
    .groupBy(PurchasesSchema.id)
    .orderBy(desc(PurchasesSchema.issuedOn), asc(PurchasesSchema.id));
  return rows.map(({ purchase, settled }) =>
    withBalance({ purchase: Schemas.SelectPurchasesSchema.parse(purchase), settled }),
  );
};

const listPurchaseSettlements = async ({
  tx,
  purchaseIds,
}: {
  tx: Tx;
  purchaseIds: Purchase["id"][];
}): Promise<PurchaseSummary["settlements"]> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;
  const rows = await tx
    .select({
      ...getColumns(PurchaseSettlementsSchema),
      bookedOn: movements.bookedOn,
      bankRelationId: movements.bankRelationId,
    })
    .from(PurchaseSettlementsSchema)
    .innerJoin(movements, eq(movements.id, PurchaseSettlementsSchema.movementId))
    .where(inArray(PurchaseSettlementsSchema.purchaseId, purchaseIds))
    .orderBy(asc(movements.bookedOn), asc(PurchaseSettlementsSchema.id));

  return ServicesSchema.PurchasesSchema.PurchaseSummarySchema.shape.settlements.parse(rows);
};

export const summarizePurchases = async ({
  tx,
  purchases,
}: {
  tx: Tx;
  purchases: Purchase[];
}): Promise<PurchaseSummary[]> => {
  if (purchases.length === 0) return [];

  const [files, settlements] = await Promise.all([
    listJournalFiles({
      tx,
      journalEntryIds: purchases.map(({ journalEntryId }) => journalEntryId),
    }),
    listPurchaseSettlements({ tx, purchaseIds: purchases.map(({ id }) => id) }),
  ]);
  const filesByEntry = Map.groupBy(files, (file) => file.journalEntryId);
  const paymentsByPurchase = Map.groupBy(settlements, (payment) => payment.purchaseId);

  return purchases.map((purchase) => {
    const own = paymentsByPurchase.get(purchase.id) ?? [];
    const settled = own.reduce((sum, { amount }) => sum + amount, 0n);
    return {
      ...withBalance({ purchase, settled }),
      files: filesByEntry.get(purchase.journalEntryId) ?? [],
      settlements: own,
    };
  });
};
