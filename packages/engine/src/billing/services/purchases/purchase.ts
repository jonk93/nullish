import { type DbUserContextArgs, type Tx, selectMany } from "@usenullish/nullish-db";
import { isNullish, nonNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import {
  BankMovementStatus,
  DbSchema,
  EXCHANGE_RATE_ONE,
  PurchaseStatus,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import { insertJournal } from "@usenullish/nullish-queries";
import type { Storage } from "@usenullish/nullish-storage";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { EngineError } from "../../../errors";
import { ServiceContext } from "../../../_service/service";
import { getMovement } from "../../../banking/_helpers/movements";
import { getAccountingSetting } from "../../../core/_helpers/accounting-settings";
import { getSystemAccounts } from "../../../ledger/_helpers/accounts-system";
import { getJournalEntry, listPostings } from "../../../ledger/_helpers/journal";
import { CreateJournalService } from "../../../ledger/services/journal/journal.create";
import {
  readVerifiedFile,
  withJournalFileUpload,
} from "../../../ledger/services/journal/journal.files";
import { UpdateJournalService } from "../../../ledger/services/journal/journal.update";
import {
  getPurchase,
  listPurchases,
  loadMatchContext,
  matchPurchase,
  matchPurchasesOfMovements,
  PurchaseNotFoundError,
  rankMatches,
  summarizePurchases,
} from "../../_helpers/purchases";

type Organization = Records["Core"]["Organizations"]["Select"];
type Movement = Records["Banking"]["Movements"]["Select"];
type Purchase = Records["Billing"]["Purchases"]["Select"];
type PurchaseSummary = Services["Purchases"]["Summary"];
type PurchaseMatch = Services["Purchases"]["Match"];
type MovementMatch = Services["Purchases"]["MovementMatch"];

export type PurchasesServiceArgs = DbUserContextArgs & {
  // Limits the service to one organization, e.g. the one of an MCP session. Without it, to the
  // organizations of the user: entering and listing purchases need it.
  organizationId?: Organization["id"];
  storage: Storage;
};

export { PurchaseNotFoundError } from "../../_helpers/purchases";
export class PurchaseClearingAccountError extends EngineError {}
export class PurchaseStatusError extends EngineError {}

const { PurchasesSchema } = DbSchema.Billing.Purchases;
const MovementsSchema = DbSchema.Banking.Movements.MovementsSchema;
const Schemas = RecordsSchema.Billing.PurchasesSchema;

const DAY = 24 * 60 * 60 * 1000;
// How far before its date the payment of a purchase is looked for, and how many are compared.
const MOVEMENTS_DAYS_BEFORE = 5;
const MOVEMENTS_LIMIT = 500;

type Booking = Pick<
  Purchase,
  | "supplier"
  | "description"
  | "issuedOn"
  | "amount"
  | "currency"
  | "exchangeRate"
  | "expenseAccountId"
  | "vatRateId"
  | "clearingAccountId"
>;

// The expense on the day of the document, against what is owed for it.
const bookingPostings = ({
  supplier,
  description,
  amount,
  currency,
  exchangeRate,
  expenseAccountId,
  vatRateId,
  clearingAccountId,
}: Booking) => {
  const posting = {
    description: isNullish(description) ? supplier : `${supplier}, ${description}`,
    currency,
    exchangeRate,
  };

  return [
    {
      ...posting,
      accountId: expenseAccountId,
      vatRateId,
      debit: amount,
      credit: 0n,
    },
    {
      ...posting,
      accountId: clearingAccountId,
      vatRateId: null,
      debit: 0n,
      credit: amount,
    },
  ];
};

// The purchases of an organization: what it owes its suppliers and the expenses which wait for
// their payment. A purchase is booked when it is entered, and settled by the movements paying it.
export class PurchasesService extends ServiceContext {
  readonly #args: PurchasesServiceArgs;

  private constructor(args: PurchasesServiceArgs) {
    const { organizationId: _organizationId, storage: _storage, ...rest } = args;
    super(rest);

    this.#args = args;
  }

  static create(args: PurchasesServiceArgs): PurchasesService {
    return new this(args);
  }

  create(args: Services["Purchases"]["Create"]["Args"]): Promise<Result<PurchaseSummary>> {
    return this._withViewRefresh(() =>
      tryCatch(async () => {
        const { file, clearingAccountId, ...values } =
          ServicesSchema.PurchasesSchema.CreatePurchaseArgsSchema.parse(args);
        const { db, userId, storage } = this.#args;
        const organizationId = this.#organizationId();

        const verified = nonNullish(file) ? readVerifiedFile(file) : undefined;

        return withJournalFileUpload({
          db,
          storage,
          run: (storeJournalFile) =>
            this._withAuth(async (tx) => {
              const booking = {
                ...values,
                description: values.description ?? null,
                vatRateId: values.vatRateId ?? null,
                exchangeRate: await this.#exchangeRate({
                  tx,
                  organizationId,
                  ...values,
                }),
                clearingAccountId:
                  clearingAccountId ??
                  (await this.#clearingAccountId({
                    tx,
                    organizationId,
                    paid: values.paid,
                  })),
              };

              const {
                entry: { id: journalEntryId },
              } = await CreateJournalService.create({
                db,
                userId,
                organizationId,
              }).__createInTx__({
                tx,
                values: {
                  entry: { validOn: booking.issuedOn, reference: null },
                  postings: bookingPostings(booking),
                },
              });

              const [row] = await tx
                .insert(PurchasesSchema)
                .values({ ...booking, organizationId, journalEntryId })
                .returning();

              const purchase = Schemas.SelectPurchasesSchema.parse(row);

              if (nonNullish(verified)) {
                await storeJournalFile({
                  tx,
                  organizationId,
                  journalEntryId,
                  file: verified,
                });
              }

              return await this.#summary({ tx, purchase });
            }),
        });
      }),
    );
  }

  // Corrects a purchase, and its booking with it: a wrong amount, a tip added to the bill, another
  // expense account. What movements have already paid stays as it was booked: the currency and the
  // clearing account no longer change, and the amount does not go below what was paid.
  update({
    purchaseId,
    values: args,
  }: {
    purchaseId: Purchase["id"];
    values: Services["Purchases"]["Update"]["Args"];
  }): Promise<Result<PurchaseSummary>> {
    return this._withViewRefresh(() =>
      tryCatch(async () => {
        const { clearingAccountId, ...values } =
          ServicesSchema.PurchasesSchema.UpdatePurchaseArgsSchema.parse(args);
        const { db, userId } = this.#args;

        return await this._withAuth(async (tx) => {
          const purchase = await this.#load({ tx, purchaseId, lock: "update" });

          if (purchase.status === PurchaseStatus.VOID) {
            throw new PurchaseStatusError("A void purchase cannot be corrected");
          }

          const { settled } = await this.#summary({ tx, purchase });

          const defined = Object.fromEntries(
            Object.entries(values).filter(([, value]) => value !== undefined),
          ) as Partial<Purchase>;
          const merged = { ...purchase, ...defined };
          const { organizationId } = purchase;

          const next = {
            ...merged,
            exchangeRate: await this.#exchangeRate({
              tx,
              organizationId,
              currency: merged.currency,
              // The rate of another currency does not carry over.
              exchangeRate:
                values.exchangeRate ??
                (merged.currency === purchase.currency ? purchase.exchangeRate : undefined),
            }),
            clearingAccountId:
              clearingAccountId ??
              (merged.paid === purchase.paid
                ? purchase.clearingAccountId
                : await this.#clearingAccountId({
                    tx,
                    organizationId,
                    paid: merged.paid,
                  })),
          };

          if (settled > 0n) {
            if (
              next.currency !== purchase.currency ||
              next.exchangeRate !== purchase.exchangeRate ||
              next.clearingAccountId !== purchase.clearingAccountId ||
              next.paid !== purchase.paid
            ) {
              throw new PurchaseStatusError(
                "A movement has already paid this purchase: its currency, its exchange rate and its clearing account no longer change",
              );
            }

            if (next.amount < settled) {
              throw new PurchaseStatusError(
                `Movements have already paid ${settled} of this purchase: its amount cannot be less`,
              );
            }
          }

          const [row] = await tx
            .update(PurchasesSchema)
            .set({
              supplier: next.supplier,
              description: next.description,
              issuedOn: next.issuedOn,
              dueOn: next.dueOn,
              paid: next.paid,
              amount: next.amount,
              currency: next.currency,
              exchangeRate: next.exchangeRate,
              expenseAccountId: next.expenseAccountId,
              vatRateId: next.vatRateId,
              clearingAccountId: next.clearingAccountId,
              paymentReference: next.paymentReference,
              // Raising the amount of a settled purchase leaves a rest to pay.
              status: next.amount === settled ? PurchaseStatus.SETTLED : PurchaseStatus.OPEN,
            })
            .where(eq(PurchasesSchema.id, purchase.id))
            .returning();

          const updated = Schemas.SelectPurchasesSchema.parse(row);

          const { version, reference } = await getJournalEntry({
            tx,
            journalId: purchase.journalEntryId,
          });

          await UpdateJournalService.create({
            db,
            userId,
            journalId: purchase.journalEntryId,
          }).__updateInTx__({
            tx,
            values: {
              entry: { validOn: updated.issuedOn, reference, version },
              postings: bookingPostings(updated),
            },
          });

          return await this.#summary({ tx, purchase: updated });
        });
      }),
    );
  }

  // Reverses the booking of a purchase entered by mistake. Only while no movement has paid any of
  // it. Its files stay with the entry which booked it.
  void({ purchaseId }: { purchaseId: Purchase["id"] }): Promise<Result<PurchaseSummary>> {
    return this._withViewRefresh(() =>
      tryCatch(() =>
        this._withAuth(async (tx) => {
          const purchase = await this.#load({ tx, purchaseId, lock: "update" });

          if (purchase.status === PurchaseStatus.VOID) {
            throw new PurchaseStatusError("The purchase is already void");
          }

          const { settled } = await this.#summary({ tx, purchase });

          if (settled > 0n) {
            throw new PurchaseStatusError("A purchase which a movement has paid cannot be voided");
          }

          const postings = await listPostings({
            tx,
            journalId: purchase.journalEntryId,
          });

          // The same entry with every debit and credit swapped, on the same day.
          const {
            entry: { id: voidJournalEntryId },
          } = await insertJournal({
            tx,
            values: {
              entry: {
                organizationId: purchase.organizationId,
                validOn: purchase.issuedOn,
                reference: null,
              },
              postings: postings.map(
                ({
                  id: _id,
                  journalEntryId: _journalEntryId,
                  createdAt: _createdAt,
                  updatedAt: _updatedAt,
                  version: _version,
                  debit,
                  credit,
                  ...rest
                }) => ({ ...rest, debit: credit, credit: debit }),
              ),
            },
          });

          const [row] = await tx
            .update(PurchasesSchema)
            .set({ status: PurchaseStatus.VOID, voidJournalEntryId })
            .where(eq(PurchasesSchema.id, purchase.id))
            .returning();

          return await this.#summary({
            tx,
            purchase: Schemas.SelectPurchasesSchema.parse(row),
          });
        }),
      ),
    );
  }

  // The inbox: by default every purchase, with `status: "open"` what still waits for a payment.
  list(args: Services["Purchases"]["List"]["Args"] = {}): Promise<Result<PurchaseSummary[]>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        const filters = ServicesSchema.PurchasesSchema.ListPurchasesArgsSchema.parse(args);
        const purchases = await listPurchases({
          tx,
          organizationId: this.#organizationId(),
          ...filters,
        });

        return await summarizePurchases({ tx, purchases });
      }),
    );
  }

  get({ purchaseId }: { purchaseId: Purchase["id"] }): Promise<Result<PurchaseSummary>> {
    return tryCatch(() =>
      this._withAuth(async (tx) =>
        this.#summary({ tx, purchase: await this.#load({ tx, purchaseId }) }),
      ),
    );
  }

  // The open purchases a movement could pay, the likeliest first.
  matchPurchases({ movementId }: { movementId: Movement["id"] }): Promise<Result<PurchaseMatch[]>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        const movement = await getMovement({ tx, id: movementId });
        const { organizationId } = movement;

        // Only money which left the account pays a purchase.
        if (this.#isForeign(organizationId) || movement.amount >= 0n) {
          return [];
        }

        const matches = await matchPurchasesOfMovements({
          tx,
          organizationId,
          movements: [movement],
        });

        return matches.get(movement.id) ?? [];
      }),
    );
  }

  // The unreconciled movements which could pay a purchase, the likeliest first.
  matchMovements({ purchaseId }: { purchaseId: Purchase["id"] }): Promise<Result<MovementMatch[]>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        const purchase = await this.#load({ tx, purchaseId });
        const { organizationId } = purchase;

        if (purchase.status !== PurchaseStatus.OPEN) {
          return [];
        }

        const [context, { remaining }, movements] = await Promise.all([
          loadMatchContext({ tx, organizationId }),
          this.#summary({ tx, purchase }),
          selectMany({
            tx,
            table: MovementsSchema,
            schema: RecordsSchema.Banking.MovementsSchema.SelectMovementsSchema,
            where: and(
              eq(MovementsSchema.organizationId, organizationId),
              eq(MovementsSchema.status, BankMovementStatus.UNRECONCILED),
              lt(MovementsSchema.amount, 0n),
              gte(
                MovementsSchema.bookedOn,
                new Date(purchase.issuedOn.getTime() - MOVEMENTS_DAYS_BEFORE * DAY),
              ),
            ),
            orderBy: [desc(MovementsSchema.bookedOn)],
            pagination: { limit: MOVEMENTS_LIMIT, offset: 0 },
          }),
        ]);

        return rankMatches(
          movements.map((movement) => ({
            movement,
            ...matchPurchase({ movement, purchase, remaining, context }),
          })),
        );
      }),
    );
  }

  async #load({
    tx,
    purchaseId,
    lock,
  }: {
    tx: Tx;
    purchaseId: Purchase["id"];
    lock?: Parameters<typeof getPurchase>[0]["lock"];
  }): Promise<Purchase> {
    const purchase = await getPurchase({ tx, id: purchaseId, lock });

    if (this.#isForeign(purchase.organizationId)) {
      throw new PurchaseNotFoundError("Purchase not found");
    }

    return purchase;
  }

  #isForeign(organizationId: Organization["id"]): boolean {
    return nonNullish(this.#args.organizationId) && this.#args.organizationId !== organizationId;
  }

  #organizationId(): Organization["id"] {
    const { organizationId } = this.#args;

    if (isNullish(organizationId)) {
      throw new PurchaseStatusError("The organization of the purchases is required");
    }

    return organizationId;
  }

  async #summary({ tx, purchase }: { tx: Tx; purchase: Purchase }): Promise<PurchaseSummary> {
    const [summary] = await summarizePurchases({ tx, purchases: [purchase] });

    if (summary === undefined) {
      throw new PurchaseNotFoundError("Purchase not found");
    }

    return summary;
  }

  async #exchangeRate({
    tx,
    organizationId,
    currency,
    exchangeRate,
  }: {
    tx: Tx;
    organizationId: Organization["id"];
    currency: Purchase["currency"];
    exchangeRate?: Purchase["exchangeRate"];
  }): Promise<Purchase["exchangeRate"]> {
    const { baseCurrency } = await getAccountingSetting({ tx, organizationId });

    if (currency === baseCurrency) {
      if (nonNullish(exchangeRate) && exchangeRate !== EXCHANGE_RATE_ONE) {
        throw new PurchaseStatusError(
          `A purchase in ${currency}, the base currency, has an exchange rate of 1`,
        );
      }

      return EXCHANGE_RATE_ONE;
    }

    if (isNullish(exchangeRate)) {
      throw new PurchaseStatusError(
        `A purchase in ${currency} needs its exchange rate to ${baseCurrency}`,
      );
    }

    return exchangeRate;
  }

  async #clearingAccountId({
    tx,
    organizationId,
    paid,
  }: {
    tx: Tx;
    organizationId: Organization["id"];
    paid: boolean;
  }): Promise<string> {
    const purpose = paid ? SystemAccountPurpose.EXPENSE_CLEARING : SystemAccountPurpose.CREDITOR;
    const accounts = await getSystemAccounts({ tx, organizationId });
    const accountId = accounts[purpose]?.accountId;

    if (isNullish(accountId)) {
      throw new PurchaseClearingAccountError(
        paid
          ? "No account is set for the expenses already paid which wait for their payment. Set the system account expense_clearing, or give a clearingAccountId"
          : "No account is set for what is owed to suppliers. Set the system account creditor, or give a clearingAccountId",
      );
    }

    return accountId;
  }
}
