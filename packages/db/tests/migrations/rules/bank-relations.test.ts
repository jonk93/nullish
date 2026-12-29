import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { SQL as BunSQL } from "bun";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sql";
import { assertNonNullish } from "@usenullish/nullish-common";
import { AccountType } from "@usenullish/nullish-schema/db";
import { envDbUrl } from "@usenullish/nullish-env";
import {
  accounts,
  bankRelations,
  bankStatements,
  billingSettings,
  billingSettingsRow,
  causeMessage,
  createBankRelation,
  createBankStatement,
  createClient,
  createClientBillingSettings,
  createOrganization,
  leafAccountId,
  resetDb,
  seedUsers,
} from "../_test-utils";

const client = new BunSQL(envDbUrl());
const db = drizzle({ client });

describe("bank relations", () => {
  let organizationId: string;
  let assetAccountId: string;

  beforeAll(async () => {
    await resetDb(db);
    await seedUsers(db);
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    organizationId = await createOrganization(db);
    assetAccountId = await leafAccountId(db, organizationId, AccountType.ASSET);
  });

  describe("wallet", () => {
    const walletAddress = "0x963ec454423cd543db08bc38fc7b3036b425b301";

    const insert = (values: Partial<typeof bankRelations.$inferInsert>) =>
      db
        .insert(bankRelations)
        .values({
          organizationId,
          name: "Wallet",
          currency: "ZCHF",
          accountId: assetAccountId,
          ...values,
        })
        .returning();

    test("accepts a wallet without IBAN", async () => {
      const [row] = await insert({ walletAddress, walletChainId: 1 });

      expect(row).toMatchObject({ iban: null, walletAddress, walletChainId: 1 });
    });

    test("resets an empty sync and preserves the identity of an imported wallet", async () => {
      const [wallet] = await insert({
        walletAddress,
        walletChainId: 1,
        walletStartOn: "2026-01-01",
      });
      assertNonNullish(wallet);
      const update = (values: Partial<typeof bankRelations.$inferInsert>) =>
        db.update(bankRelations).set(values).where(eq(bankRelations.id, wallet.id)).returning();
      expect((await update({ walletChainId: 10 }))[0]?.walletStartOn).toBeNull();

      await db.insert(bankStatements).values({
        organizationId,
        bankRelationId: wallet.id,
        bankMessageId: crypto.randomUUID(),
        bankStatementId: crypto.randomUUID(),
        startOn: new Date("2026-01-01"),
        endOn: new Date("2026-01-31"),
        openingBalance: 0n,
        closingBalance: 100n,
        currency: "ZCHF",
      });

      for (const change of [
        { walletChainId: 1 },
        { walletSavings: true },
        { walletAddress: "0x1234567890123456789012345678901234567890" },
        {
          currency: "CHF",
          walletAddress: null,
          walletChainId: null,
          iban: "CH9300762011623852957",
        },
      ]) {
        const error = await update(change).catch((e: unknown) => e);
        expect(causeMessage(error)).toContain("already has statements");
      }
      expect((await update({ name: "Treasury" }))[0]?.name).toBe("Treasury");
    });

    test("accepts the same address on another chain only", async () => {
      await insert({ walletAddress, walletChainId: 1 });
      await insert({ walletAddress, walletChainId: 8453 });

      const error = await insert({ walletAddress, walletChainId: 1 }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_org_wallet_uidx");
    });

    test("accepts the savings of a wallet next to the wallet, once", async () => {
      await insert({ walletAddress, walletChainId: 1 });
      await insert({ walletAddress, walletChainId: 1, walletSavings: true });

      const error = await insert({ walletAddress, walletChainId: 1, walletSavings: true }).catch(
        (e: unknown) => e,
      );

      expect(causeMessage(error)).toContain("bank_relations_org_wallet_uidx");
    });

    test("rejects savings without wallet", async () => {
      const error = await insert({
        iban: "CH9300762011623852957",
        currency: "CHF",
        walletSavings: true,
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_wallet_savings_requires_wallet");
    });

    test.each([
      ["neither an IBAN nor a wallet", { currency: "CHF" }, "bank_relations_iban_wallet_or_card"],
      [
        "an IBAN and a wallet",
        { iban: "CH9300762011623852957", walletAddress, walletChainId: 1 },
        "bank_relations_iban_wallet_or_card",
      ],
      [
        "a wallet in CHF",
        { walletAddress, walletChainId: 1, currency: "CHF" },
        "bank_relations_wallet_currency",
      ],
      ["an IBAN in ZCHF", { iban: "CH9300762011623852957" }, "bank_relations_wallet_currency"],
      [
        "the zero address",
        { walletAddress: "0x0000000000000000000000000000000000000000", walletChainId: 1 },
        "bank_relations_wallet_nonzero",
      ],
      ["a wallet without chain", { walletAddress }, "bank_relations_wallet_chain"],
      [
        "an address that is not in lowercase",
        { walletAddress: walletAddress.toUpperCase(), walletChainId: 1 },
        "bank_relations_wallet_address_format",
      ],
      [
        "a wallet with an invoice IBAN",
        { walletAddress, walletChainId: 1, invoiceIban: "CH4431999123000889012" },
        "bank_relations_invoice_iban_requires_iban",
      ],
    ])("rejects %s", async (_, values, constraint) => {
      const error = await insert(values).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain(constraint);
    });
  });

  describe("card", () => {
    const insert = async (values: Partial<typeof bankRelations.$inferInsert>) =>
      db
        .insert(bankRelations)
        .values({
          organizationId,
          name: "Visa",
          currency: "CHF",
          accountId: await leafAccountId(db, organizationId, AccountType.LIABILITY),
          ...values,
        })
        .returning();

    test("accepts a card with its last four digits and a liability account", async () => {
      const [row] = await insert({ cardLast4: "1234" });

      expect(row).toMatchObject({ iban: null, walletAddress: null, cardLast4: "1234" });
    });

    test.each([
      ["more than the last four digits", { cardLast4: "4000123412341234" }],
      ["letters", { cardLast4: "12a4" }],
    ])("rejects %s", async (_, values) => {
      const error = await insert(values).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_card_last4_format");
    });

    test("keeps the card and currency of imported amounts, but allows a rename", async () => {
      const [card] = await insert({ cardLast4: "1234" });
      assertNonNullish(card);
      await createBankStatement(db, organizationId, card.id);
      const update = (values: Partial<typeof bankRelations.$inferInsert>) =>
        db.update(bankRelations).set(values).where(eq(bankRelations.id, card.id)).returning();

      for (const change of [
        { cardLast4: "5678" },
        { currency: "EUR" },
        { cardLast4: null, iban: "CH9300762011623852957", accountId: assetAccountId },
      ]) {
        const error = await update(change).catch((e: unknown) => e);
        expect(causeMessage(error)).toContain("already has statements");
      }
      expect((await update({ name: "Company card" }))[0]?.name).toBe("Company card");
    });

    test("rejects a card as a default payment account for the organization or a client", async () => {
      const [card] = await insert({ cardLast4: "1234" });
      assertNonNullish(card);
      const clientId = await createClient(db, organizationId);
      const settings = await billingSettingsRow(db, organizationId);
      const orgError = await db
        .update(billingSettings)
        .set({ bankRelationId: card.id })
        .where(eq(billingSettings.id, settings.id))
        .catch((e: unknown) => e);
      const clientError = await createClientBillingSettings(db, organizationId, clientId, {
        bankRelationId: card.id,
      }).catch((e: unknown) => e);

      expect(causeMessage(orgError)).toContain("cannot receive payments");
      expect(causeMessage(clientError)).toContain("cannot receive payments");
    });

    test("rejects a card with an IBAN", async () => {
      const error = await insert({ cardLast4: "1234", iban: "CH9300762011623852957" }).catch(
        (e: unknown) => e,
      );

      expect(causeMessage(error)).toContain("bank_relations_iban_wallet_or_card");
    });

    test("rejects a card on an asset account", async () => {
      const error = await insert({ cardLast4: "1234", accountId: assetAccountId }).catch(
        (e: unknown) => e,
      );

      expect(causeMessage(error)).toContain("is not a liability account of the organization");
    });

    test("rejects a bank account which becomes a card on its asset account", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      });

      const error = await db
        .update(bankRelations)
        .set({ iban: null, cardLast4: "1234" })
        .where(eq(bankRelations.id, bankRelationId))
        .catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("is not a liability account of the organization");
    });
  });

  describe("check_bank_relation_ledger_account", () => {
    test("accepts an asset account of the organization without child accounts", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      });

      const [row] = await db
        .select()
        .from(bankRelations)
        .where(eq(bankRelations.id, bankRelationId));

      expect(row?.accountId).toBe(assetAccountId);
    });

    test("rejects an account that is not an asset account", async () => {
      const expenseAccountId = await leafAccountId(db, organizationId, AccountType.EXPENSE);

      const error = await createBankRelation(db, organizationId, {
        accountId: expenseAccountId,
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("is not an asset account of the organization");
    });

    test("rejects an account of another organization", async () => {
      const otherOrganizationId = await createOrganization(db);
      const otherAccountId = await leafAccountId(db, otherOrganizationId, AccountType.ASSET);

      const error = await createBankRelation(db, organizationId, {
        accountId: otherAccountId,
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("is not an asset account of the organization");
    });

    test("rejects an account that has child accounts", async () => {
      const [leaf] = await db.select().from(accounts).where(eq(accounts.id, assetAccountId));
      assertNonNullish(leaf?.parentId);

      const error = await createBankRelation(db, organizationId, {
        accountId: leaf.parentId,
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("has child accounts");
    });

    test("rejects changing the ledger account to one that is not an asset account", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      });
      const expenseAccountId = await leafAccountId(db, organizationId, AccountType.EXPENSE);

      const error = await db
        .update(bankRelations)
        .set({ accountId: expenseAccountId })
        .where(eq(bankRelations.id, bankRelationId))
        .catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("is not an asset account of the organization");
    });
  });

  describe("constraints", () => {
    test("rejects an IBAN with spaces or lowercase letters", async () => {
      const error = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
        iban: "ch93 0076 2011 6238 5295 7",
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_iban_format");
    });

    test("rejects the same IBAN twice in an organization", async () => {
      await createBankRelation(db, organizationId, { accountId: assetAccountId });

      const error = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_org_iban_uidx");
    });

    test("accepts the same IBAN in two organizations", async () => {
      const otherOrganizationId = await createOrganization(db);
      const otherAccountId = await leafAccountId(db, otherOrganizationId, AccountType.ASSET);

      await createBankRelation(db, organizationId, { accountId: assetAccountId });
      const otherBankRelationId = await createBankRelation(db, otherOrganizationId, {
        accountId: otherAccountId,
      });

      const [row] = await db
        .select()
        .from(bankRelations)
        .where(eq(bankRelations.id, otherBankRelationId));

      expect(row?.organizationId).toBe(otherOrganizationId);
    });

    test("accepts an invoice IBAN along with the IBAN", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
        invoiceIban: "CH4431999123000889012",
      });

      const [row] = await db
        .select()
        .from(bankRelations)
        .where(eq(bankRelations.id, bankRelationId));

      expect(row?.invoiceIban).toBe("CH4431999123000889012");
    });

    test("rejects an invoice IBAN with spaces or lowercase letters", async () => {
      const error = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
        invoiceIban: "ch44 3199 9123 0008 8901 2",
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_invoice_iban_format");
    });

    test("rejects the same invoice IBAN twice in an organization", async () => {
      await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
        invoiceIban: "CH4431999123000889012",
      });

      const error = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
        iban: "CH5604835012345678009",
        invoiceIban: "CH4431999123000889012",
      }).catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("bank_relations_org_invoice_iban_uidx");
    });
  });

  describe("check_organization_immutable", () => {
    test("rejects changing organization_id once set", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      });
      const otherOrganizationId = await createOrganization(db);

      const error = await db
        .update(bankRelations)
        .set({ organizationId: otherOrganizationId })
        .where(eq(bankRelations.id, bankRelationId))
        .catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("organization_id cannot be changed once set");
    });
  });

  describe("check_billing_settings_bank_relation", () => {
    test("accepts a bank relation of the organization as default", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      });
      const settings = await billingSettingsRow(db, organizationId);

      const [updated] = await db
        .update(billingSettings)
        .set({ bankRelationId })
        .where(eq(billingSettings.id, settings.id))
        .returning();

      expect(updated?.bankRelationId).toBe(bankRelationId);
    });

    test("rejects a bank relation of another organization as default", async () => {
      const otherOrganizationId = await createOrganization(db);
      const otherAccountId = await leafAccountId(db, otherOrganizationId, AccountType.ASSET);
      const otherBankRelationId = await createBankRelation(db, otherOrganizationId, {
        accountId: otherAccountId,
      });
      const settings = await billingSettingsRow(db, organizationId);

      const error = await db
        .update(billingSettings)
        .set({ bankRelationId: otherBankRelationId })
        .where(eq(billingSettings.id, settings.id))
        .catch((e: unknown) => e);

      expect(causeMessage(error)).toContain("does not belong to the organization");
    });

    test("allows clearing the default bank relation", async () => {
      const bankRelationId = await createBankRelation(db, organizationId, {
        accountId: assetAccountId,
      });
      const settings = await billingSettingsRow(db, organizationId);

      await db
        .update(billingSettings)
        .set({ bankRelationId })
        .where(eq(billingSettings.id, settings.id));

      const [updated] = await db
        .update(billingSettings)
        .set({ bankRelationId: null })
        .where(eq(billingSettings.id, settings.id))
        .returning();

      expect(updated?.bankRelationId).toBeNull();
    });
  });
});
