import { SystemAccountPurpose } from "./accounts-system";

export const QUANTITY_DECIMALS = 3;

export enum InvoiceStatus {
  DRAFT = "draft",
  OPEN = "open",
  PAID = "paid",
  UNCOLLECTIBLE = "uncollectible",
  VOID = "void",
}

export enum InvoiceLineType {
  ITEM = "item",
  DISCOUNT = "discount",
  // A set-off (Verrechnung): an amount the client is owed, settled against the invoice after VAT. It
  // lowers what remains to pay, never the turnover nor the VAT.
  SETOFF = "setoff",
}

// The lines the client is charged: they make the turnover and the VAT of the invoice.
export const INVOICE_CHARGE_LINE_TYPES: InvoiceLineType[] = [
  InvoiceLineType.ITEM,
  InvoiceLineType.DISCOUNT,
];

export const INVOICE_RESERVED_ACCOUNT_PURPOSES: readonly SystemAccountPurpose[] = [
  SystemAccountPurpose.DEBTOR,
  SystemAccountPurpose.ROUNDING_DIFFERENCES,
  SystemAccountPurpose.EXCHANGE_RATE_GAINS,
  SystemAccountPurpose.EXCHANGE_RATE_LOSSES,
  SystemAccountPurpose.VAT_TAX_DUE,
  SystemAccountPurpose.VAT_REMUNERATION_RECEIVED,
  SystemAccountPurpose.SETTLEMENT_ACCOUNT_VAT,
  SystemAccountPurpose.REGARDS_TAX,
  SystemAccountPurpose.TAX_PRE_MATERIAL,
  SystemAccountPurpose.TAX_PRE_INVESTMENT,
  SystemAccountPurpose.TRANSITORY_TAX_ACCOUNT_PRE,
  SystemAccountPurpose.TAX_PRE_TAX_CUTS,
  SystemAccountPurpose.TAX_PRE_TAX_CORRECTION,
];
