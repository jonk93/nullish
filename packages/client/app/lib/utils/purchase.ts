import { isNullish } from "@usenullish/nullish-common";
import { BankMovementStatus, PurchaseKind } from "@usenullish/nullish-schema/db";
import type { Api } from "@usenullish/nullish-schema/server";

type Movement = Api["BankMovements"]["Client"]["BankMovement"];
type Bank = Api["BankRelations"]["Client"]["BankRelation"];

export const canPayPurchase = (
  movement: Pick<Movement, "amount" | "status" | "walletEvent" | "counterpartyName">,
  bank: Pick<Bank, "walletSavings">,
) =>
  movement.status === BankMovementStatus.UNRECONCILED &&
  movement.amount < 0n &&
  !bank.walletSavings &&
  (isNullish(movement.walletEvent) ||
    (movement.walletEvent === "transfer" && !isNullish(movement.counterpartyName)));

export const purchaseDefaults = (
  movement: Pick<
    Movement,
    "id" | "bookedOn" | "valueOn" | "amount" | "currency" | "counterpartyName" | "description"
  >,
  bank: Pick<Bank, "cardLast4">,
) => ({
  supplier: movement.counterpartyName ?? movement.description ?? undefined,
  issuedOn: isNullish(bank.cardLast4) ? movement.bookedOn : (movement.valueOn ?? movement.bookedOn),
  kind: PurchaseKind.PAID_EXPENSE,
  amount: -movement.amount,
  currency: movement.currency,
  movementId: movement.id,
});

export type PurchaseDefaults = Partial<ReturnType<typeof purchaseDefaults>>;
