import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { migrate as migrateFrom } from "drizzle-orm/bun-sql/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { envDbMigrationsFolder, envDbUrl } from "@usenullish/nullish-env";
import { migrate } from "../../src/_setup";
import { DbInstance } from "../../src/db/instance";
import { upgradeDatabase } from "../../src/upgrade";
import { seedUsers, TEST_USER_ID } from "../migrations/_test-utils";

const base = Bun.argv[2] ?? "9b1654244a67c38371187c7956048f6c50817acc";
const revision = (
  await $`git rev-parse --verify --end-of-options ${base + "^{commit}"}`.text()
).trim();
const url = envDbUrl();
const { hostname, pathname } = new URL(url);
assert(
  ["127.0.0.1", "localhost", "[::1]"].includes(hostname) && pathname === "/nullish_upgrade",
  "Use an empty local PostgreSQL cluster with NULLISH_DB_NAME=nullish_upgrade",
);

const instance = DbInstance.open({ url });
const db = instance.connection;
const sql = db.$client;
const history = () =>
  sql<{ name: string; hash: string }[]>`SELECT * FROM system.migrations ORDER BY id`;
const directory = await mkdtemp(join(tmpdir(), "nullish-upgrade-"));
try {
  const [check] = await sql`
    SELECT current_database() = 'nullish_upgrade'
      AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated_user')
      AND NOT EXISTS (SELECT FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')) AS empty
  `;
  assert(check.empty, "The upgrade fixture requires a fresh PostgreSQL cluster");

  await $`git archive ${revision} -- 'packages/db/migrations/*/migration.sql' | tar -xf - -C ${directory}`;
  await migrateFrom(db, {
    migrationsFolder: join(directory, "packages/db/migrations"),
    migrationsSchema: "system",
    migrationsTable: "migrations",
  });
  const before = await history();
  await seedUsers(db);
  const [organization] = await sql.begin(async (tx) => {
    await tx`SELECT auth.set_current_user_id(${TEST_USER_ID})`;
    return tx`INSERT INTO core.organizations (name, legal_form) VALUES ('Upgrade', 'llc') RETURNING id`;
  });
  const organizationId = organization.id;
  const [client] = await sql`
    INSERT INTO billing.clients (organization_id, name, address)
    VALUES (${organizationId}, 'Client', 'Hauptstrasse 7a') RETURNING id
  `;
  const [invoice] = await sql`
    INSERT INTO billing.invoices (organization_id, client_id, issue_on, currency)
    VALUES (${organizationId}, ${client.id}, current_date, 'CHF') RETURNING id
  `;
  await sql`
    INSERT INTO billing.lines (organization_id, invoice_id, type, description, quantity, unit_price)
    VALUES (${organizationId}, ${invoice.id}, 'item', 'Prior sale', 1, 11026)
  `;
  await sql`
    WITH entry AS (
      INSERT INTO ledger.journal_entries (organization_id, valid_on, reference)
      VALUES (${organizationId}, current_date, 'Outstanding balance')
      RETURNING id
    )
    INSERT INTO ledger.postings (organization_id, journal_entry_id, account_id, debit, credit, currency)
    SELECT a.organization_id, entry.id, a.id,
      CASE WHEN a.code = '1100' THEN 11026 ELSE 0 END,
      CASE WHEN a.code = '1020' THEN 11026 ELSE 0 END, 'CHF'
    FROM ledger.accounts a CROSS JOIN entry
    WHERE a.organization_id = ${organizationId} AND a.code IN ('1100', '1020')
  `;
  const postings = () =>
    sql`SELECT id, account_id, journal_entry_id, debit, credit FROM ledger.postings ORDER BY id`;
  const original = await postings();
  assert.equal(original.length, 2);

  const preview = await upgradeDatabase({ apply: false });
  assert.equal(preview.applied, before.length);
  assert.deepEqual(await history(), before);
  assert.deepEqual(await upgradeDatabase({ apply: true }), preview);
  const after = await history();
  assert.deepEqual(
    after.slice(before.length).map((row) => row.name),
    preview.pending,
  );
  assert.deepEqual(after.slice(0, before.length), [...before]);
  const files = readMigrationFiles({ migrationsFolder: envDbMigrationsFolder() });
  assert.equal(after.length, files.length);
  assert.deepEqual(
    new Map(after.map((r) => [r.name, r.hash])),
    new Map(files.map((f) => [f.name, f.hash])),
  );
  await migrate({ db });
  assert.deepEqual(await history(), after);
  assert.deepEqual(await postings(), original);

  const [result] = await sql`
    SELECT
      EXISTS (SELECT FROM billing.clients WHERE id = ${client.id} AND address = 'Hauptstrasse 7a'
        AND building_number IS NULL) AS address,
      EXISTS (SELECT FROM billing.lines WHERE invoice_id = ${invoice.id} AND unit_price = 11026
        AND vat_rate_id IS NULL AND account_id IS NULL AND set_off_posting_id IS NULL) AS invoice,
      EXISTS (SELECT FROM ledger.accounts WHERE organization_id = ${organizationId} AND code = '1440') AS securities,
      EXISTS (SELECT FROM pg_trigger WHERE tgname = 'notify_membership_deletions' AND tgrelid = 'core.memberships'::regclass) AS memberships,
      EXISTS (SELECT FROM pg_trigger WHERE tgname = 'notify_organization_changes' AND tgrelid = 'billing.lines'::regclass) AS changes
  `;
  assert.deepEqual(result, {
    address: true,
    invoice: true,
    securities: true,
    memberships: true,
    changes: true,
  });
  console.log(`Upgrade from ${base} passed (${before.length} to ${after.length} migrations)`);
} finally {
  await instance.close();
  await rm(directory, { recursive: true, force: true });
}
