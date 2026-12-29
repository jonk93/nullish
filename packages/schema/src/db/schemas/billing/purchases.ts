import * as pg from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { BillingSchema } from "./_schema";
import { primaryKey } from "../_common";
import { auditFields } from "../_audit";
import { organizationPolicies } from "../_policies";
import { organizationIdReference } from "../core/organizations";
import { accountIdReference } from "../ledger/accounts";
import { JournalEntriesSchema, journalEntryIdReference } from "../ledger/journal";
import { movementIdReference } from "../banking/movements";
import { currencyValue } from "../_currency";
import { monetaryFields } from "../_monetary";
import { date } from "../_temporal";
import { PurchaseStatus } from "../../constants/purchases";

export const purchaseStatus = BillingSchema.enum("purchase_status", PurchaseStatus);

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
    // The entry which books it: debit expense, credit clearing account. Correcting the purchase
    // corrects this entry, and its files are the files of this entry.
    journalEntryId: journalEntryIdReference(),
    // The entry which reverses it, once it is void.
    voidJournalEntryId: pg.uuid().references(() => JournalEntriesSchema.id),
    // What tells its payment apart: a QR or creditor reference, an IBAN, a wallet address.
    paymentReference: pg.text(),
    status: purchaseStatus().notNull().default(PurchaseStatus.OPEN),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({
      organizationId: table.organizationId,
      tableName: "purchases",
    }),
    pg.index("purchases_organization_status_idx").on(table.organizationId, table.status),
    pg.uniqueIndex("purchases_journal_entry_uidx").on(table.journalEntryId),
    pg.uniqueIndex("purchases_void_journal_entry_uidx").on(table.voidJournalEntryId),
    pg.check("purchases_amount_positive", sql`${table.amount} > 0`),
    pg.check("purchases_supplier", sql`length(${table.supplier}) BETWEEN 1 AND 200`),
    pg.check(
      "purchases_due_after_issue",
      sql`${table.dueOn} IS NULL OR ${table.dueOn} >= ${table.issuedOn}`,
    ),
    pg.check(
      "purchases_void",
      sql`(${table.status} = 'void') = (${table.voidJournalEntryId} IS NOT NULL)`,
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

// A movement pays a purchase, in full or in part. One movement can pay several purchases and one
// purchase can be paid by several movements: what remains due is its amount minus its settlements.
export const PurchaseSettlementsSchema = BillingSchema.table(
  "purchase_settlements",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    purchaseId: purchaseIdReference(),
    movementId: movementIdReference(),
    // The part of the purchase this movement pays, in the currency of the purchase. The movement
    // can be in another one: what the two are worth differs by an exchange difference.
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
