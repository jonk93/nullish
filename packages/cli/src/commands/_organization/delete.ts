import { confirm, intro, isCancel, log, multiselect, note } from "@clack/prompts";
import {
  type DeletedOrganization,
  DeleteOrganizationService,
} from "@usenullish/nullish-admin/organizations";
import { formatDate, isArrayAtLeastOne } from "@usenullish/nullish-common";
import { MOVEMENT_DOCUMENTS_STORAGE_PATH } from "@usenullish/nullish-schema/db";
import { createStorage } from "@usenullish/nullish-storage/create";
import { withDbContext } from "../../db";
import { hasArgs } from "../../utils/args";
import { lime } from "../../utils/colors";
import { cancel, exit } from "../../utils/exit";
import { refreshAccountBalances } from "../../services/reports";
import { DbAdminContext } from "@usenullish/nullish-db";

// TODO: maybe use another locale? like OS or something
const LOCALE = "de-CH";

const DAY_MS = 24 * 60 * 60 * 1000;

const daysSince = ({ date }: { date: Date }): number =>
  Math.floor((Date.now() - date.getTime()) / DAY_MS);

export const organizationDelete = async (args?: string[]) => {
  console.log();
  intro(lime("nullish"));

  const dryRun = hasArgs({ args, options: ["--dry-run"] });

  await withDbContext(async (dbContext) => {
    const organizations = await listDeletedOrganizations({ dbContext });

    if (!isArrayAtLeastOne(organizations)) {
      log.info("No organization is marked as deleted. No changes needed.");
      return;
    }

    const organizationIds = await multiselect({
      message: "Which organizations would you like to delete?",
      options: organizations.map(({ id, name, deletedAt }) => ({
        label: `${name} (on ${formatDate({ locale: LOCALE, date: deletedAt })}, ${daysSince({ date: deletedAt })} day(s) ago)`,
        value: id,
      })),
      required: true,
    });

    if (isCancel(organizationIds)) {
      cancel();
    }

    const organizationsToDelete = organizations.filter(({ id }) => organizationIds.includes(id));

    if (dryRun) {
      note(
        organizationsToDelete.map(({ name }) => name).join("\n"),
        `${organizationsToDelete.length} organization(s) would have been deleted.`,
      );
      return;
    }

    const confirmed = await confirm({
      message: "Deleting an organization cannot be undone. Are you sure you want to continue?",
    });

    if (isCancel(confirmed) || !confirmed) {
      cancel();
    }

    const storage = createStorage();
    for (const { id } of organizationsToDelete) {
      await deleteOrganization({ dbContext, organizationId: id });

      // Only remove files after the permanent deletion has committed.
      const path = [MOVEMENT_DOCUMENTS_STORAGE_PATH, id].join("/");
      await storage.delete({ path, modifiedBefore: new Date() }).catch(() => {
        log.warn("The organization was deleted, but its receipts need manual removal from " + path);
      });
    }

    await refreshAccountBalances({ dbContext });

    note(
      organizationsToDelete.map(({ name }) => name).join("\n"),
      `${organizationsToDelete.length} organization(s) deleted.`,
    );
  });
};

const listDeletedOrganizations = async ({
  dbContext,
}: {
  dbContext: DbAdminContext;
}): Promise<DeletedOrganization[]> => {
  const result = await DeleteOrganizationService.create({
    db: dbContext.connection,
  }).list();

  if (result.status === "error") {
    exit({
      msg: "Cannot list the organizations marked as deleted.",
      err: result.err,
    });
  }

  return result.result;
};

const deleteOrganization = async ({
  dbContext,
  organizationId,
}: {
  dbContext: DbAdminContext;
  organizationId: DeletedOrganization["id"];
}): Promise<void> => {
  const result = await DeleteOrganizationService.create({
    db: dbContext.connection,
  }).delete({ organizationId });

  if (result.status === "error") {
    exit({
      msg: `Cannot delete the organization ${organizationId}.`,
      err: result.err,
    });
  }
};
