// A purchase is what a supplier is owed: an invoice to pay, or an expense already paid whose
// payment has not been matched yet. It is open until the movements which pay it settle it in full.
export enum PurchaseStatus {
  OPEN = "open",
  SETTLED = "settled",
  VOID = "void",
}

// Kind records how the expense was incurred. Only status and settlements describe
// its reconciliation. Keep the existing paid flag at the database and API boundaries.
export enum PurchaseKind {
  INVOICE = "invoice",
  PAID_EXPENSE = "paid",
}

export const purchaseKind = ({ paid }: { paid: boolean }): PurchaseKind =>
  paid ? PurchaseKind.PAID_EXPENSE : PurchaseKind.INVOICE;
