import { JobFactory } from "./_job";
import { ScheduledJob } from "./_job.scheduled";
import type { Common } from "@usenullish/nullish-schema/primitives";
import { type Jobs, JobsSchema } from "@usenullish/nullish-schema/jobs";
import { SyncWalletsWorker } from "./workers/sync-wallets/worker";
import type { JobArgs } from "../_types";
import { ScheduledJobKey } from "../constants";

const SyncWalletsJobPayloadSchema = JobsSchema.SyncWalletsSchema.SyncWalletsPayloadSchema;
const SyncWalletsJobResultSchema = JobsSchema.SyncWalletsSchema.SyncWalletsResultSchema;

export const SYNC_WALLETS_INTERVAL_MS = 15 * 60 * 1000;

@JobFactory
export class SyncWalletsJob extends ScheduledJob<
  typeof SyncWalletsJobPayloadSchema,
  typeof SyncWalletsJobResultSchema
> {
  protected constructor(args: JobArgs) {
    super({
      ...args,
      key: ScheduledJobKey.SyncWallets,
      payloadSchema: SyncWalletsJobPayloadSchema,
      resultSchema: SyncWalletsJobResultSchema,
      intervalMs: SYNC_WALLETS_INTERVAL_MS,
    });
  }

  static async start({ dbUrl }: { dbUrl: Common["PostgresUrl"] }): Promise<SyncWalletsJob> {
    return new this({ dbUrl });
  }

  protected override async worker(): Promise<Jobs["SyncWallets"]["Result"]> {
    const result = await SyncWalletsWorker.create().run();

    if (result.status === "error") {
      throw result.err;
    }

    return null;
  }
}
