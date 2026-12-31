import { type MigrationMeta, readMigrationFiles } from "drizzle-orm/migrator";
import { envDbMigrationsFolder, envDbUrl } from "@usenullish/nullish-env";
import { migrate } from "./_setup";
import { DbInstance } from "./db/instance";

interface AppliedMigration {
  name: string | null;
  hash: string;
}

export const planUpgrade = ({
  files,
  history,
}: {
  files: Pick<MigrationMeta, "name" | "hash">[];
  history: AppliedMigration[];
}) => {
  if (!history.length) throw new Error("Expected an existing database with migration history.");

  // After merging upstream, a pending migration can predate one already applied on the fork.
  const pending = new Map(files.map(({ name, hash }) => [name, hash]));
  for (const { name, hash } of history) {
    if (!name || !pending.has(name)) {
      throw new Error(`Unknown, unnamed or duplicate migration in the database: ${name}.`);
    }
    if (pending.get(name) !== hash)
      throw new Error(`Migration SQL differs from the database: ${name}.`);
    pending.delete(name);
  }
  return { applied: history.length, pending: [...pending.keys()] };
};

export const upgradeDatabase = async ({ apply }: { apply: boolean }) => {
  // openDb runs migrations immediately, including when the caller only wants a preview.
  const instance = DbInstance.open({ url: envDbUrl() });
  const db = instance.connection;
  try {
    const files = readMigrationFiles({ migrationsFolder: envDbMigrationsFolder() });
    const inspect = async () =>
      planUpgrade({
        files,
        history: await db.$client<AppliedMigration[]>`SELECT name, hash FROM system.migrations`,
      });
    const plan = await inspect();
    if (apply && plan.pending.length) {
      await migrate({ db });
      if ((await inspect()).pending.length)
        throw new Error("Migrations are still pending after the upgrade.");
    }
    return plan;
  } finally {
    await instance.close();
  }
};
