import { type Tx, selectMany } from "@usenullish/nullish-db";
import { DbSchema } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import type { Services } from "@usenullish/nullish-schema/services";
import type { LockStrength } from "drizzle-orm/pg-core";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { EngineError } from "../../errors";

type Purchase = Records["Billing"]["Purchases"]["Select"];
type PurchaseFile = Records["Billing"]["PurchaseFiles"]["Select"];
type PurchaseSettlement = Records["Billing"]["PurchaseSettlements"]["Select"];
type PurchaseSummary = Services["Purchases"]["Summary"];

export class PurchaseNotFoundError extends EngineError {}

const { PurchasesSchema, PurchaseFilesSchema, PurchaseSettlementsSchema } =
  DbSchema.Billing.Purchases;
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
  currency,
}: {
  tx: Tx;
  organizationId: Purchase["organizationId"];
  status?: Purchase["status"];
  paid?: Purchase["paid"];
  currency?: Purchase["currency"];
}): Promise<Purchase[]> =>
  selectMany({
    tx,
    table: PurchasesSchema,
    schema: Schemas.SelectPurchasesSchema,
    where: and(
      eq(PurchasesSchema.organizationId, organizationId),
      status === undefined ? undefined : eq(PurchasesSchema.status, status),
      paid === undefined ? undefined : eq(PurchasesSchema.paid, paid),
      currency === undefined ? undefined : eq(PurchasesSchema.currency, currency),
    ),
    orderBy: [desc(PurchasesSchema.issuedOn), asc(PurchasesSchema.id)],
  });

export const listPurchaseFiles = ({
  tx,
  purchaseIds,
}: {
  tx: Tx;
  purchaseIds: Purchase["id"][];
}): Promise<PurchaseFile[]> =>
  purchaseIds.length === 0
    ? Promise.resolve([])
    : selectMany({
        tx,
        table: PurchaseFilesSchema,
        schema: Schemas.SelectPurchaseFilesSchema,
        where: inArray(PurchaseFilesSchema.purchaseId, purchaseIds),
        orderBy: [asc(PurchaseFilesSchema.createdAt), asc(PurchaseFilesSchema.id)],
      });

export const listPurchaseSettlements = ({
  tx,
  purchaseIds,
}: {
  tx: Tx;
  purchaseIds: Purchase["id"][];
}): Promise<PurchaseSettlement[]> =>
  purchaseIds.length === 0
    ? Promise.resolve([])
    : selectMany({
        tx,
        table: PurchaseSettlementsSchema,
        schema: Schemas.SelectPurchaseSettlementsSchema,
        where: inArray(PurchaseSettlementsSchema.purchaseId, purchaseIds),
        orderBy: [asc(PurchaseSettlementsSchema.createdAt), asc(PurchaseSettlementsSchema.id)],
      });

// What remains due is never stored: it is the amount minus what the movements have paid.
export const summarizePurchases = async ({
  tx,
  purchases,
}: {
  tx: Tx;
  purchases: Purchase[];
}): Promise<PurchaseSummary[]> => {
  const purchaseIds = purchases.map(({ id }) => id);

  const [files, settlements] = await Promise.all([
    listPurchaseFiles({ tx, purchaseIds }),
    listPurchaseSettlements({ tx, purchaseIds }),
  ]);

  return purchases.map((purchase) => {
    const own = settlements.filter(({ purchaseId }) => purchaseId === purchase.id);
    const settled = own.reduce((sum, { amount }) => sum + amount, 0n);

    return {
      purchase,
      settled,
      remaining: purchase.amount - settled,
      files: files.filter(({ purchaseId }) => purchaseId === purchase.id),
      settlements: own,
    };
  });
};
