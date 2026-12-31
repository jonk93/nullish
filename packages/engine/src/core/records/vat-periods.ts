import {
  assertArrayExactlyOne,
  tryCatch,
  nonNullish,
  type Option,
  type Result,
} from "@usenullish/nullish-common";
import {
  type Db,
  DbSchema,
  DbMaterializedView,
  VatPeriodStatus,
} from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import type {
  DbCollectionStoreInitArgs,
  DbStoreInitArgs,
  DbCollectionStore,
  DbStore,
  DbListWithCountArgs,
  DbListResult,
} from "../../store";
import { DbCollectionRecordsById } from "../../_records/collection-records-by-id";
import { DbRecordsById } from "../../_records/records-by-id";
import type { DbRecordsSortField } from "../../_records/records";
import { and, eq } from "drizzle-orm";
import { updateMany } from "@usenullish/nullish-db";
import { reconcileVatRounding } from "../_helpers/vat-rounding";

type SelectVatPeriods = Records["Core"]["VatPeriods"]["Select"];
type InsertVatPeriods = Records["Core"]["VatPeriods"]["Insert"];
type UpdateVatPeriods = Records["Core"]["VatPeriods"]["Update"];

type VatPeriodsSortField = DbRecordsSortField<Db["Core"]["VatPeriods"]>;
type FilterVatPeriods = Records["Core"]["VatPeriods"]["Filter"];

type SelectOrganizations = Records["Core"]["Organizations"]["Select"];

export class DbVatPeriods
  extends DbRecordsById<Db["Core"]["VatPeriods"]>
  implements DbStore<SelectVatPeriods, SelectVatPeriods["id"], UpdateVatPeriods>
{
  private constructor(args: DbStoreInitArgs) {
    super({
      ...args,
      table: DbSchema.Core.Vat.VatPeriodsSchema,
    });
  }

  static create(args: DbStoreInitArgs): DbVatPeriods {
    return new this(args);
  }

  find({ pKey: id }: { pKey: SelectVatPeriods["id"] }): Promise<Result<Option<SelectVatPeriods>>> {
    return this._queryOneById({
      id,
      schema: RecordsSchema.Core.VatSchema.SelectVatPeriodsSchema,
    });
  }

  update({
    values,
    pKey: id,
  }: {
    values: Pick<UpdateVatPeriods, "version"> & Partial<Omit<UpdateVatPeriods, "version">>;
    pKey: SelectVatPeriods["id"];
  }): Promise<Result<SelectVatPeriods>> {
    const returningSchema = RecordsSchema.Core.VatSchema.SelectVatPeriodsSchema;
    if (values.status !== VatPeriodStatus.CLOSED) {
      return this._updateAndReturnOneById({ id, values, returningSchema });
    }

    // Closing is irreversible. The version check and the journal share a transaction so
    // an unsuccessful close leaves no adjustment, and a second close cannot book it twice.
    return tryCatch(async () => {
      const { period, adjusted } = await this._withAuthAndStream(async (tx) => {
        const periods = await updateMany({
          tx,
          table: this._table,
          values,
          returningSchema,
          where: eq(this._table.id, id),
        });
        assertArrayExactlyOne(periods);
        const [period] = periods;
        const adjusted = await reconcileVatRounding({ tx, period });
        return { period, adjusted };
      });

      if (adjusted) {
        await this._refreshView({
          view: DbMaterializedView.Ledger.AccountBalances.AccountBalancesMaterializedView,
        });
      }
      return period;
    });
  }
}

export class DbCollectionVatPeriods
  extends DbCollectionRecordsById<Db["Core"]["VatPeriods"], SelectOrganizations["id"]>
  implements
    DbCollectionStore<SelectVatPeriods, InsertVatPeriods, VatPeriodsSortField, FilterVatPeriods>
{
  private constructor(args: DbCollectionStoreInitArgs<SelectOrganizations["id"]>) {
    super({
      ...args,
      table: DbSchema.Core.Vat.VatPeriodsSchema,
      foreignKeyColumn: DbSchema.Core.Vat.VatPeriodsSchema.organizationId,
    });
  }

  static create(
    args: DbCollectionStoreInitArgs<SelectOrganizations["id"]>,
  ): DbCollectionVatPeriods {
    return new this(args);
  }

  list({
    filters,
    ...args
  }: DbListWithCountArgs<VatPeriodsSortField, FilterVatPeriods>): Promise<
    Result<DbListResult<SelectVatPeriods>>
  > {
    return this._queryWithForeignKeyId({
      schema: RecordsSchema.Core.VatSchema.SelectVatPeriodsSchema,
      ...args,
      filters: {
        values: filters,
        schema: RecordsSchema.Core.VatSchema.FilterVatPeriodsSchema,
        where: ({ status }) => and(nonNullish(status) ? eq(this._table.status, status) : undefined),
      },
    });
  }

  insert({ values }: { values: InsertVatPeriods }): Promise<Result<SelectVatPeriods>> {
    return this.__insertWithForeignKeyId({
      values,
      returningSchema: RecordsSchema.Core.VatSchema.SelectVatPeriodsSchema,
    });
  }
}
