import { upgradeDatabase } from "@usenullish/nullish-db";
import { UPGRADE_DESCRIPTION } from "../_constants";
import { log } from "../utils/log";

export const helpUpgrade = () =>
  log(`${UPGRADE_DESCRIPTION}

Usage: nullish upgrade [--apply]
  Without options, only read the history of an existing database.
  --apply   Run pending migrations. Back up the database and stop all writers first.`);

export const upgrade = async (args: string[]) => {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) {
    throw new Error("Usage: nullish upgrade [--apply]");
  }
  const apply = args[0] === "--apply";
  const { applied, pending } = await upgradeDatabase({ apply });
  log(`${applied} migrations verified. ${pending.length} ${apply ? "newly applied" : "pending"}.`);
  for (const name of pending) log(name);
};
