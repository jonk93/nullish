import { CoreSchema } from "./_schema";
import { primaryKey } from "../_common";
import { organizationIdReference } from "./organizations";
import { currencyCodeReference } from "./currencies";
import { accountIdReference } from "../ledger/accounts";
import * as pg from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { auditFields } from "../_audit";
import { authUserIdReferenceOptional } from "../auth/users";
import { organizationPolicies } from "../_policies";
import { ibanFormatCheck, walletAddressFormatCheck } from "../_bank";

export const BankRelationsSchema = CoreSchema.table(
  "bank_relations",
  {
    id: primaryKey(),
    organizationId: organizationIdReference(),
    name: pg.text().notNull(),
    // Either an IBAN, the address of a wallet and the EIP-155 ID of its chain, or the last four
    // digits of a credit card. Never the number of the card.
    iban: pg.text(),
    cardLast4: pg.text(),
    walletAddress: pg.text(),
    walletChainId: pg.integer(),
    // What the wallet holds in the savings modules of Frankencoin, instead of the wallet itself.
    walletSavings: pg.boolean().notNull().default(false),
    // The first sync may have no finalized movements and hence no statement yet.
    walletStartOn: pg.date({ mode: "string" }),
    // Syncs the wallet on a schedule and books the payments which settle an invoice exactly, at
    // WALLET_PARITY.
    autoReconcile: pg.boolean().notNull().default(false),
    // The user who enabled it, on whose behalf it runs. Computed by a trigger.
    autoReconcileBy: authUserIdReferenceOptional({ onDelete: "set null" }),
    // The IBAN printed on the invoices, when it differs from the IBAN of the account. For example, in
    // Switzerland and Liechtenstein, a QR-IBAN for QR-bills with a QR reference.
    invoiceIban: pg.text(),
    currency: currencyCodeReference(),
    accountId: accountIdReference(),
    ...auditFields(),
  },
  (table) => [
    ...organizationPolicies({
      organizationId: table.organizationId,
      tableName: "bank_relations",
    }),
    pg.uniqueIndex("bank_relations_org_iban_uidx").on(table.organizationId, table.iban),
    pg.check(
      "bank_relations_wallet_currency",
      sql`(${table.walletAddress} IS NOT NULL) = (${table.currency} = 'ZCHF')`,
    ),
    pg.check(
      "bank_relations_wallet_nonzero",
      sql`${table.walletAddress} <> '0x0000000000000000000000000000000000000000'`,
    ),
    pg.check("bank_relations_iban_format", ibanFormatCheck(table.iban)),
    pg
      .uniqueIndex("bank_relations_org_invoice_iban_uidx")
      .on(table.organizationId, table.invoiceIban),
    pg
      .uniqueIndex("bank_relations_org_wallet_uidx")
      .on(table.organizationId, table.walletChainId, table.walletAddress, table.walletSavings),
    pg.check("bank_relations_wallet_address_format", walletAddressFormatCheck(table.walletAddress)),
    pg.check(
      "bank_relations_iban_wallet_or_card",
      sql`num_nonnulls(${table.iban}, ${table.walletAddress}, ${table.cardLast4}) = 1`,
    ),
    pg.check("bank_relations_card_last4_format", sql`${table.cardLast4} ~ '^[0-9]{4}$'`),
    pg.check(
      "bank_relations_auto_reconcile_requires_wallet",
      sql`NOT ${table.autoReconcile} OR ${table.walletAddress} IS NOT NULL`,
    ),
    pg.check(
      "bank_relations_wallet_savings_requires_wallet",
      sql`NOT ${table.walletSavings} OR ${table.walletAddress} IS NOT NULL`,
    ),
    pg.check(
      "bank_relations_wallet_chain",
      sql`num_nonnulls(${table.walletAddress}, ${table.walletChainId}) <> 1`,
    ),
    pg.check(
      "bank_relations_invoice_iban_requires_iban",
      sql`${table.invoiceIban} IS NULL OR ${table.iban} IS NOT NULL`,
    ),
    pg.check("bank_relations_invoice_iban_format", ibanFormatCheck(table.invoiceIban)),
  ],
);

export const bankRelationIdReferenceOptional = () =>
  pg.uuid().references(() => BankRelationsSchema.id);

export const bankRelationIdReference = () => bankRelationIdReferenceOptional().notNull();
