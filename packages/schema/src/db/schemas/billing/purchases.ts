import * as pg from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { BillingSchema } from "./_schema";
import { primaryKey } from "../_common";
import { auditFields } from "../_audit";
import { organizationPolicies } from "../_policies";
import { organizationIdReference } from "../core/organizations";
import { accountIdReference } from "../ledger/accounts";
import { journalEntryIdReference } from "../ledger/journal";
import { movementIdReference } from "../banking/movements";
import { currencyValue } from "../_currency";
import { monetaryFields } from "../_monetary";
import { date } from "../_temporal";
import { checkHashFormat, hash } from "../_hash";
import { PurchaseJournalEntryType, PurchaseStatus } from "../../constants/purchases";
import { MOVEMENT_DOCUMENT_MAX_SIZE } from "../../constants/movement-documents";

export const purchaseStatus = BillingSchema.enum("purchase_status", PurchaseStatus);

export const purchaseJournalEntryType = BillingSchema.enum(
  "purchase_journal_entry_type",
  PurchaseJournalEntryType,
);

// What the organization owes for something it bought: the invoice of a supplier, a till receipt,
// a subscription. It is booked on the day of the document, the expense against a clearing account,
// and stays open until bank, wallet or card movements settle it.
export const PurchasesSchema = BillingSchema.table(
  "purchases",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    supplier: pg.text().notNull(),
    description: pg.text(),
    // The date on the document, on which the expense is booked.
    issuedOn: date().notNull(),
    // Until when it has to be paid, for an invoice.
    dueOn: date(),
    // Already paid when it was entered, e.g. a restaurant bill paid by card: only its payment has
    // to be found. It decides which clearing account carries it, so that what is owed to suppliers
    // is told apart from expenses which wait for their movement.
    paid: pg.boolean().notNull().default(false),
    // VAT included, in the smallest unit of the currency.
    amount: currencyValue().notNull(),
    ...monetaryFields(),
    expenseAccountId: accountIdReference(),
    clearingAccountId: accountIdReference(),
    // What tells its payment apart: a QR or creditor reference, an IBAN, a wallet address.
    paymentReference: pg.text(),
    status: purchaseStatus().notNull().default(PurchaseStatus.OPEN),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({ organizationId: table.organizationId, tableName: "purchases" }),
    pg.index("purchases_organization_status_idx").on(table.organizationId, table.status),
    pg.check("purchases_amount_positive", sql`${table.amount} > 0`),
    pg.check("purchases_supplier", sql`length(${table.supplier}) BETWEEN 1 AND 200`),
    pg.check(
      "purchases_due_after_issue",
      sql`${table.dueOn} IS NULL OR ${table.dueOn} >= ${table.issuedOn}`,
    ),
    pg.check(
      "purchases_accounts_differ",
      sql`${table.expenseAccountId} <> ${table.clearingAccountId}`,
    ),
  ],
);

export const purchaseIdReference = () =>
  pg
    .uuid()
    .references(() => PurchasesSchema.id, { onDelete: "cascade" })
    .notNull();

export const PurchaseJournalEntriesSchema = BillingSchema.table(
  "purchase_journal_entries",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    purchaseId: purchaseIdReference(),
    journalEntryId: journalEntryIdReference(),
    type: purchaseJournalEntryType().notNull(),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({
      organizationId: table.organizationId,
      tableName: "purchase_journal_entries",
    }),
    pg.uniqueIndex("purchase_journal_entries_journal_entry_uidx").on(table.journalEntryId),
    pg.uniqueIndex("purchase_journal_entries_purchase_type_uidx").on(table.purchaseId, table.type),
  ],
);

// A movement pays a purchase, in full or in part. One movement can pay several purchases and one
// purchase can be paid by several movements: what remains due is its amount minus its settlements.
export const PurchaseSettlementsSchema = BillingSchema.table(
  "purchase_settlements",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    purchaseId: purchaseIdReference(),
    movementId: movementIdReference(),
    // The part of the purchase this movement pays, in the currency of both.
    amount: currencyValue().notNull(),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({
      organizationId: table.organizationId,
      tableName: "purchase_settlements",
    }),
    pg
      .uniqueIndex("purchase_settlements_purchase_movement_uidx")
      .on(table.purchaseId, table.movementId),
    pg.index("purchase_settlements_movement_idx").on(table.movementId),
    pg.check("purchase_settlements_amount_positive", sql`${table.amount} > 0`),
  ],
);

// The files of a purchase: the invoice, the receipt, its photo. The file itself is kept by the
// storage of the instance, under a key derived from the ids of the row.
export const PurchaseFilesSchema = BillingSchema.table(
  "purchase_files",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    purchaseId: purchaseIdReference(),
    fileName: pg.text().notNull(),
    contentType: pg.text().notNull(),
    // In bytes.
    size: pg.integer().notNull(),
    sha256: hash().notNull(),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({ organizationId: table.organizationId, tableName: "purchase_files" }),
    pg.uniqueIndex("purchase_files_purchase_sha256_uidx").on(table.purchaseId, table.sha256),
    pg.check(
      "purchase_files_size",
      sql`${table.size} > 0 AND ${table.size} <= ${sql.raw(`${MOVEMENT_DOCUMENT_MAX_SIZE}`)}`,
    ),
    pg.check("purchase_files_file_name", sql`length(${table.fileName}) BETWEEN 1 AND 255`),
    checkHashFormat({ name: "purchase_files_sha256_format", column: table.sha256 }),
  ],
);
