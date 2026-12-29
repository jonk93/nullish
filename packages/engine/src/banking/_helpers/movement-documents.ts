import { type Tx, selectMany } from "@usenullish/nullish-db";
import { DbSchema } from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { and, asc, eq, inArray } from "drizzle-orm";
import { EngineError } from "../../errors";

type MovementDocument = Records["Banking"]["MovementDocuments"]["Select"];
type DocumentKey = Pick<MovementDocument, "movementId" | "id">;
type DocumentArgs = DocumentKey & { tx: Tx };

export class MovementDocumentDuplicateError extends EngineError {}
export class MovementDocumentNotFoundError extends EngineError {}

const documents = DbSchema.Banking.MovementDocuments.MovementDocumentsSchema;
const movements = DbSchema.Banking.Movements.MovementsSchema;
const schema = RecordsSchema.Banking.MovementDocumentsSchema.SelectMovementDocumentsSchema;

export const movementOrganizationId = async ({
  tx,
  movementId,
  forWrite = false,
}: {
  tx: Tx;
  movementId: MovementDocument["movementId"];
  forWrite?: boolean;
}) => {
  const query = tx
    .select({ organizationId: movements.organizationId })
    .from(movements)
    .where(eq(movements.id, movementId));

  // A locking read also applies the movement's update policy, excluding read-only members.
  const [movement] = await (forWrite ? query.for("key share") : query);
  if (movement === undefined) {
    throw new MovementDocumentNotFoundError("Bank movement not found");
  }
  return movement.organizationId;
};

export const listMovementDocuments = ({
  tx,
  movementIds,
}: {
  tx: Tx;
  movementIds: MovementDocument["movementId"][];
}): Promise<MovementDocument[]> =>
  selectMany({
    tx,
    table: documents,
    schema,
    where: inArray(documents.movementId, movementIds),
    orderBy: [asc(documents.createdAt), asc(documents.id)],
  });

export const insertMovementDocument = async ({
  tx,
  values,
}: {
  tx: Tx;
  values: Records["Banking"]["MovementDocuments"]["Insert"];
}): Promise<MovementDocument> => {
  const [row] = await tx
    .insert(documents)
    .values(values)
    .onConflictDoNothing({ target: [documents.movementId, documents.sha256] })
    .returning();
  if (row === undefined) {
    throw new MovementDocumentDuplicateError("This file is already attached to the movement");
  }
  return schema.parse(row);
};

const byId = ({ id, movementId }: DocumentKey) =>
  and(eq(documents.id, id), eq(documents.movementId, movementId));

const requireDocument = (row: unknown): MovementDocument => {
  if (row === undefined) {
    throw new MovementDocumentNotFoundError("Receipt not found");
  }
  return schema.parse(row);
};

export const getMovementDocument = async ({ tx, ...key }: DocumentArgs) => {
  const [row] = await tx.select().from(documents).where(byId(key));
  return requireDocument(row);
};

export const deleteMovementDocument = async ({ tx, ...key }: DocumentArgs) => {
  const [row] = await tx.delete(documents).where(byId(key)).returning();
  return requireDocument(row);
};
