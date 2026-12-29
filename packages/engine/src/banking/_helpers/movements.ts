import type { SelectManyFilterArgs, Tx } from "@usenullish/nullish-db";
import { selectMany, updateMany } from "@usenullish/nullish-db";
import {
  BankMovementStatus,
  type Db,
  DbSchema,
  EXCHANGE_RATE_ONE,
  WALLET_CURRENCY,
} from "@usenullish/nullish-schema/db";
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lte,
  max,
  not,
  or,
  sql,
  sum,
  type SQL,
} from "drizzle-orm";
import type { LockStrength } from "drizzle-orm/pg-core";
import { EngineError } from "../../errors";
import { ilikeContains } from "../../_query/helpers";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import {
  assertArrayExactlyOne,
  isNullish,
  nonNullish,
  notEmptyString,
  type Option,
} from "@usenullish/nullish-common";

type SelectMovements = Records["Banking"]["Movements"]["Select"];
type InsertMovements = Records["Banking"]["Movements"]["Insert"];
type FilterMovements = Records["Banking"]["Movements"]["Filter"];
type UpdateMovements = Records["Banking"]["Movements"]["Update"];

export const movementExchangeRate = ({
  movement: { id, currency },
  baseCurrency,
  exchangeRate,
}: {
  movement: SelectMovements;
  baseCurrency: string;
  exchangeRate: Option<number>;
}): number => {
  if (currency === baseCurrency) {
    if (nonNullish(exchangeRate) && exchangeRate !== EXCHANGE_RATE_ONE) {
      throw new EngineError(
        `Bank movement ${id} is in ${currency}, expected an exchange rate of 1`,
      );
    }
    return EXCHANGE_RATE_ONE;
  }
  if (isNullish(exchangeRate)) {
    throw new EngineError(
      `Bank movement ${id} is in ${currency}, its exchange rate to ${baseCurrency} is required`,
    );
  }
  return exchangeRate;
};

export const buildMovementsWhere = ({
  status,
  bookedOnFrom,
  bookedOnTo,
  reference,
  documents,
}: FilterMovements): Option<SQL> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;
  const files = DbSchema.Ledger.JournalFiles.JournalEntryFilesSchema;
  const movementEntries = DbSchema.Banking.MovementJournal.MovementJournalEntriesSchema;
  const { PurchasesSchema: purchases, PurchaseSettlementsSchema: settlements } =
    DbSchema.Billing.Purchases;
  // A file on the entry which books the movement, or on a purchase the movement pays.
  const hasDocument = sql`(EXISTS (
    SELECT 1 FROM ${files}
    JOIN ${movementEntries} ON ${movementEntries.journalEntryId} = ${files.journalEntryId}
    WHERE ${movementEntries.movementId} = ${movements.id}
  ) OR EXISTS (
    SELECT 1 FROM ${files}
    JOIN ${purchases} ON ${purchases.journalEntryId} = ${files.journalEntryId}
    JOIN ${settlements} ON ${settlements.purchaseId} = ${purchases.id}
    WHERE ${settlements.movementId} = ${movements.id}
  ))`;

  return and(
    nonNullish(status) ? eq(movements.status, status) : undefined,
    nonNullish(bookedOnFrom) ? gte(movements.bookedOn, bookedOnFrom) : undefined,
    nonNullish(bookedOnTo) ? lte(movements.bookedOn, bookedOnTo) : undefined,
    notEmptyString(reference)
      ? ilikeContains({ column: movements.creditorReference, value: reference })
      : undefined,
    documents === "with" ? hasDocument : undefined,
    documents === "without" ? not(hasDocument) : undefined,
  );
};

export const listMovements = async ({
  tx,
  bankRelationId,
  filters,
  ...queryArgs
}: {
  tx: Tx;
  bankRelationId: SelectMovements["bankRelationId"];
  filters: Option<FilterMovements>;
} & Required<SelectManyFilterArgs>): Promise<SelectMovements[]> =>
  await selectMany({
    tx,
    table: DbSchema.Banking.Movements.MovementsSchema,
    schema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
    where: and(
      eq(DbSchema.Banking.Movements.MovementsSchema.bankRelationId, bankRelationId),
      isNullish(filters) ? undefined : buildMovementsWhere(filters),
    ),
    ...queryArgs,
  });

export const insertNotConflictingNewMovements = async ({
  tx,
  values,
}: {
  tx: Tx;
  values: [InsertMovements, ...InsertMovements[]];
}): Promise<SelectMovements[]> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  const rows = await tx
    .insert(movements)
    .values(values)
    .onConflictDoNothing({ target: [movements.bankRelationId, movements.dedupeHash] })
    .returning();

  return rows.map((row) => RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema.parse(row));
};

export const listImportedDedupeHashes = async ({
  tx,
  bankRelationId,
  dedupeHashes,
}: {
  tx: Tx;
  bankRelationId: SelectMovements["bankRelationId"];
  dedupeHashes: [SelectMovements["dedupeHash"], ...SelectMovements["dedupeHash"][]];
}): Promise<Set<SelectMovements["dedupeHash"]>> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  const rows = await tx
    .select({ dedupeHash: movements.dedupeHash })
    .from(movements)
    .where(
      and(
        eq(movements.bankRelationId, bankRelationId),
        inArray(movements.dedupeHash, dedupeHashes),
      ),
    );

  return new Set(rows.map(({ dedupeHash }) => dedupeHash));
};

export const listImportedAmounts = async ({
  tx,
  bankRelationId,
  dedupeHashes,
}: {
  tx: Tx;
  bankRelationId: SelectMovements["bankRelationId"];
  dedupeHashes: [SelectMovements["dedupeHash"], ...SelectMovements["dedupeHash"][]];
}): Promise<Map<SelectMovements["dedupeHash"], SelectMovements["amount"]>> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  const rows = await tx
    .select({ dedupeHash: movements.dedupeHash, amount: movements.amount })
    .from(movements)
    .where(
      and(
        eq(movements.bankRelationId, bankRelationId),
        inArray(movements.dedupeHash, dedupeHashes),
      ),
    );

  return new Map(rows.map(({ dedupeHash, amount }) => [dedupeHash, amount]));
};

export const countUnreconciledMovements = async ({
  tx,
  bankRelationIds,
}: {
  tx: Tx;
  bankRelationIds: [SelectMovements["bankRelationId"], ...SelectMovements["bankRelationId"][]];
}): Promise<Map<SelectMovements["bankRelationId"], number>> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  const rows = await tx
    .select({ bankRelationId: movements.bankRelationId, unreconciled: count() })
    .from(movements)
    .where(
      and(
        inArray(movements.bankRelationId, bankRelationIds),
        eq(movements.status, BankMovementStatus.UNRECONCILED),
      ),
    )
    .groupBy(movements.bankRelationId);

  return new Map(rows.map(({ bankRelationId, unreconciled }) => [bankRelationId, unreconciled]));
};

export const getMovement = async ({
  tx,
  id,
  lock,
}: { tx: Tx; lock?: LockStrength } & Pick<SelectMovements, "id">): Promise<SelectMovements> => {
  const movements = await selectMany({
    tx,
    table: DbSchema.Banking.Movements.MovementsSchema,
    schema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
    where: eq(DbSchema.Banking.Movements.MovementsSchema.id, id),
    lock,
  });

  const [movement] = movements;
  if (!movement) throw new EngineError("Movement not found");
  return movement;
};

export const updateMovement = async ({
  tx,
  movementId,
  values,
}: {
  tx: Tx;
  movementId: SelectMovements["id"];
  values: Partial<UpdateMovements>;
}): Promise<SelectMovements> => {
  const updatedMovements = await updateMany<SelectMovements, Db["Banking"]["Movements"]>({
    tx,
    table: DbSchema.Banking.Movements.MovementsSchema,
    values,
    returningSchema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
    where: eq(DbSchema.Banking.Movements.MovementsSchema.id, movementId),
  });

  assertArrayExactlyOne(updatedMovements);

  const [updatedMovement] = updatedMovements;
  return updatedMovement;
};

export const listWalletCandidates = async ({
  tx,
  bankRelationId,
  after,
  limit,
}: {
  tx: Tx;
  bankRelationId: SelectMovements["bankRelationId"];
  after: Option<SelectMovements>;
  limit: number;
}): Promise<SelectMovements[]> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  // Rows leave the result as we reconcile them. An offset would skip the next rows.
  return await selectMany({
    tx,
    table: movements,
    schema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
    where: and(
      eq(movements.bankRelationId, bankRelationId),
      eq(movements.status, BankMovementStatus.UNRECONCILED),
      eq(movements.currency, WALLET_CURRENCY),
      inArray(movements.walletEvent, ["transfer", "Saved", "Withdrawn"]),
      nonNullish(after)
        ? or(
            gt(movements.bookedOn, after.bookedOn),
            and(eq(movements.bookedOn, after.bookedOn), gt(movements.id, after.id)),
          )
        : undefined,
    ),
    orderBy: [asc(movements.bookedOn), asc(movements.id)],
    pagination: { limit, offset: 0 },
  });
};

export const listWalletTransactionMovements = async ({
  tx,
  bankRelationIds,
  bankReferences,
}: {
  tx: Tx;
  bankRelationIds: SelectMovements["bankRelationId"][];
  bankReferences: NonNullable<SelectMovements["bankReference"]>[];
}): Promise<SelectMovements[]> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  return await selectMany({
    tx,
    table: movements,
    schema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
    where: and(
      inArray(movements.bankRelationId, bankRelationIds),
      inArray(movements.bankReference, bankReferences),
      isNotNull(movements.walletEvent),
      eq(movements.currency, WALLET_CURRENCY),
    ),
  });
};

// What each card owes: the sum of its movements, on the day of the last one. The transactions of a
// card are imported in any order, e.g. a missing month later, so the statement which ends last
// does not necessarily carry the last balance.
export const listCardBalances = async ({
  tx,
  bankRelationIds,
}: {
  tx: Tx;
  bankRelationIds: [SelectMovements["bankRelationId"], ...SelectMovements["bankRelationId"][]];
}): Promise<Map<SelectMovements["bankRelationId"], { amount: bigint; on: Date }>> => {
  const movements = DbSchema.Banking.Movements.MovementsSchema;

  const rows = await tx
    .select({
      bankRelationId: movements.bankRelationId,
      total: sum(movements.amount),
      on: max(movements.bookedOn),
    })
    .from(movements)
    .where(inArray(movements.bankRelationId, bankRelationIds))
    .groupBy(movements.bankRelationId);

  return new Map(
    rows.flatMap(({ bankRelationId, total, on }) =>
      on === null ? [] : [[bankRelationId, { amount: BigInt(total ?? 0), on: new Date(on) }]],
    ),
  );
};
