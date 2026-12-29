// A purchase is what a supplier is owed: an invoice to pay, or an expense already paid whose
// payment has not been matched yet. It is open until the movements which pay it settle it in full.
export enum PurchaseStatus {
  OPEN = "open",
  SETTLED = "settled",
  VOID = "void",
}
