import { isNullish, nonNullish } from "@usenullish/nullish-common";
import type { Tx } from "@usenullish/nullish-db";
import { DbSchema } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { and, eq, inArray, or } from "drizzle-orm";
import { EngineError } from "../../errors";

type InsertMovement = Records["Banking"]["Movements"]["Insert"];
export type CardMovement = Omit<
  InsertMovement,
  "organizationId" | "bankRelationId" | "statementId" | "currency"
>;

// Issuers can relabel merchants or categories between exports. Match their IDs
// even when the text changes, but never assume a free-text reference is unique.
export const pendingCardMovements = async ({
  tx,
  bankRelationId,
  movements,
  referenceIsId,
}: {
  tx: Tx;
  bankRelationId: InsertMovement["bankRelationId"];
  movements: CardMovement[];
  referenceIsId: boolean;
}): Promise<CardMovement[]> => {
  if (movements.length === 0) {
    return [];
  }

  const table = DbSchema.Banking.Movements.MovementsSchema;
  const hashes = movements.map(({ dedupeHash }) => dedupeHash);
  const references = referenceIsId ? movements.map((m) => m.bankReference).filter(nonNullish) : [];
  const existing = await tx
    .select({
      dedupeHash: table.dedupeHash,
      bankReference: table.bankReference,
      amount: table.amount,
      bookedOn: table.bookedOn,
    })
    .from(table)
    .where(
      and(
        eq(table.bankRelationId, bankRelationId),
        or(inArray(table.dedupeHash, hashes), inArray(table.bankReference, references)),
      ),
    );

  const imported = new Set(existing.map((m) => m.dedupeHash));
  const byId = new Map<string, Pick<CardMovement, "amount" | "bookedOn">>();
  for (const row of existing) {
    if (nonNullish(row.bankReference)) {
      byId.set(row.bankReference, row);
    }
  }

  return movements.filter((movement) => {
    const { bankReference, amount, bookedOn, dedupeHash } = movement;
    if (!referenceIsId || isNullish(bankReference)) {
      return !imported.has(dedupeHash);
    }
    const previous = byId.get(bankReference);
    if (isNullish(previous)) {
      byId.set(bankReference, movement);
      return true;
    }
    if (previous.amount !== amount || previous.bookedOn.getTime() !== bookedOn.getTime()) {
      throw new EngineError("A transaction ID has conflicting dates or amounts for this card");
    }
    return false;
  });
};
