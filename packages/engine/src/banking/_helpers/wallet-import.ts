import { eq } from "drizzle-orm";
import type { Tx } from "@usenullish/nullish-db";
import {
  assertArrayAtLeastOne,
  assertArrayExactlyOne,
  isNullish,
  type Option,
} from "@usenullish/nullish-common";
import { DbSchema } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { insertNotConflictingNewMovements, listImportedDedupeHashes } from "./movements";
import { insertNotConflictingNewStatement } from "./statements";
import { type WalletMovement, WalletUnbalancedError } from "./wallet-movements";

type BankRelation = Records["Core"]["BankRelations"]["Select"];

// A full sync can contain 50,000 rows. Each insert binds several parameters per row.
const BATCH_SIZE = 1000;

export const setWalletStartOn = async ({
  tx,
  id,
  walletStartOn,
}: {
  tx: Tx;
  id: BankRelation["id"];
  walletStartOn: string;
}): Promise<BankRelation> => {
  const relations = DbSchema.Core.Bank.BankRelationsSchema;
  const rows = await tx
    .update(relations)
    .set({ walletStartOn })
    .where(eq(relations.id, id))
    .returning();
  assertArrayExactlyOne(rows);
  return RecordsSchema.Core.BankSchema.SelectBankRelationsSchema.parse(rows[0]);
};

export const importWalletMovements = async ({
  tx,
  bankRelation: { id: bankRelationId, organizationId, currency },
  latest,
  movements,
}: {
  tx: Tx;
  bankRelation: BankRelation;
  latest: Option<{ amount: bigint; on: Date }>;
  movements: WalletMovement[];
}): Promise<number> => {
  const pending: WalletMovement[] = [];
  let balance = latest?.amount;
  let date = latest?.on;

  for (let offset = 0; offset < movements.length; offset += BATCH_SIZE) {
    const batch = movements.slice(offset, offset + BATCH_SIZE);
    const dedupeHashes = batch.map(({ dedupeHash }) => dedupeHash);
    assertArrayAtLeastOne(dedupeHashes);
    const imported = await listImportedDedupeHashes({ tx, bankRelationId, dedupeHashes });

    for (const movement of batch) {
      // Sync overlaps the previous statement's last day. Only a prefix may already be imported.
      if (imported.has(movement.dedupeHash)) {
        if (pending.length > 0) {
          throw new WalletUnbalancedError("The wallet has a gap in its imported transfers");
        }
        continue;
      }

      balance ??= movement.balance - movement.amount;
      if (
        balance < 0n ||
        balance + movement.amount !== movement.balance ||
        (date !== undefined && movement.bookedOn < date)
      ) {
        throw new WalletUnbalancedError(
          "The transfers of the wallet do not add up to its balance, nothing was imported",
        );
      }

      pending.push(movement);
      balance = movement.balance;
      date = movement.bookedOn;
    }
  }

  const first = pending.at(0);
  const last = pending.at(-1);
  if (isNullish(first) || isNullish(last)) {
    return 0;
  }

  const statement = await insertNotConflictingNewStatement({
    tx,
    values: {
      organizationId,
      bankRelationId,
      bankMessageId: last.dedupeHash,
      bankStatementId: last.dedupeHash,
      startOn: first.bookedOn,
      endOn: last.bookedOn,
      openingBalance: first.balance - first.amount,
      closingBalance: last.balance,
      currency,
    },
  });

  if (isNullish(statement)) {
    throw new WalletUnbalancedError("A wallet statement conflicted with a previous import");
  }

  for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
    const values: Records["Banking"]["Movements"]["Insert"][] = pending
      .slice(offset, offset + BATCH_SIZE)
      .map(({ balance: _, ...movement }) => ({
        ...movement,
        organizationId,
        bankRelationId,
        statementId: statement.id,
        currency,
      }));
    assertArrayAtLeastOne(values);
    const inserted = await insertNotConflictingNewMovements({ tx, values });
    if (inserted.length !== values.length) {
      throw new WalletUnbalancedError("A wallet movement conflicted with a previous import");
    }
  }

  return pending.length;
};
