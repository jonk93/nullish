import { posix } from "node:path";
import type { DbUserContextArgs, Tx } from "@usenullish/nullish-db";
import { isNullish, nonNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import {
  DbSchema,
  MOVEMENT_DOCUMENT_EXTENSIONS,
  MOVEMENT_DOCUMENTS_STORAGE_PATH,
  PurchaseJournalEntryType,
  PurchaseStatus,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import { type Records, RecordsSchema } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import { insertJournal } from "@usenullish/nullish-queries";
import type { Storage } from "@usenullish/nullish-storage";
import { and, eq } from "drizzle-orm";
import { EngineError } from "../../../errors";
import { ServiceContext } from "../../../_service/service";
import { getMovement } from "../../../banking/_helpers/movements";
import { readVerifiedFile } from "../../../banking/services/movement.documents";
import { getAccountingSetting } from "../../../core/_helpers/accounting-settings";
import { getSystemAccounts } from "../../../ledger/_helpers/accounts-system";
import { listPostings } from "../../../ledger/_helpers/journal";
import { CreateJournalService } from "../../../ledger/services/journal/journal.create";
import {
  getPurchase,
  listPurchases,
  listPurchaseSettlements,
  PurchaseNotFoundError,
  summarizePurchases,
} from "../../_helpers/purchases";

type Organization = Records["Core"]["Organizations"]["Select"];
type Movement = Records["Banking"]["Movements"]["Select"];
type Purchase = Records["Billing"]["Purchases"]["Select"];
type PurchaseFile = Records["Billing"]["PurchaseFiles"]["Select"];
type PurchaseSummary = Services["Purchases"]["Summary"];
type PurchaseMatch = Services["Purchases"]["Match"];
type FileArgs = Services["Purchases"]["File"]["Args"];

export type PurchasesServiceArgs = DbUserContextArgs & {
  organizationId: Organization["id"];
  storage: Storage;
};

export class PurchaseClearingAccountError extends EngineError {}
export class PurchaseStatusError extends EngineError {}
export class PurchaseFileDuplicateError extends EngineError {}

const { PurchasesSchema, PurchaseFilesSchema, PurchaseJournalEntriesSchema } =
  DbSchema.Billing.Purchases;
const Schemas = RecordsSchema.Billing.PurchasesSchema;

const DAY = 24 * 60 * 60 * 1000;
// A card books a purchase a few days later, and the day before in another time zone.
const PAID_DAYS_BEFORE = 1;
const PAID_DAYS_AFTER = 10;
// An invoice is rarely paid long after it was due.
const DUE_DAYS_AFTER = 60;

const normalize = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

export const purchaseFileStorageKey = ({
  organizationId,
  purchaseId,
  id,
  contentType,
}: Pick<PurchaseFile, "organizationId" | "purchaseId" | "id" | "contentType">): string =>
  posix.join(
    MOVEMENT_DOCUMENTS_STORAGE_PATH,
    organizationId,
    "purchases",
    purchaseId,
    `${id}.${MOVEMENT_DOCUMENT_EXTENSIONS[contentType]}`,
  );

// Why a movement could be the payment of a purchase.
export const matchPurchase = ({
  movement,
  purchase,
  remaining,
}: {
  movement: Movement;
  purchase: Purchase;
  remaining: bigint;
}): PurchaseMatch["reasons"] => {
  const reasons: PurchaseMatch["reasons"] = [];

  const reference = isNullish(purchase.paymentReference)
    ? ""
    : normalize(purchase.paymentReference);
  const texts = [
    movement.creditorReference,
    movement.counterpartyIban,
    movement.communication,
    movement.description,
    movement.bankReference,
  ]
    .filter(nonNullish)
    .map(normalize);

  if (reference.length >= 6 && texts.some((text) => text.includes(reference))) {
    reasons.push("reference");
  }

  if (remaining === -movement.amount) {
    reasons.push("amount");
  }

  const days = (movement.bookedOn.getTime() - purchase.issuedOn.getTime()) / DAY;
  const lastDay = purchase.paid
    ? PAID_DAYS_AFTER
    : ((purchase.dueOn ?? purchase.issuedOn).getTime() - purchase.issuedOn.getTime()) / DAY +
      DUE_DAYS_AFTER;

  if (days >= -PAID_DAYS_BEFORE && days <= lastDay) {
    reasons.push("date");
  }

  // A card statement shortens and decorates the name of a merchant: one word in common, of at
  // least four letters, is enough to recognize it.
  const words = (text: string): string[] =>
    text
      .toLowerCase()
      .split(/[^a-z0-9äöüéèàç]+/)
      .filter((word) => word.length >= 4);
  const supplier = words(purchase.supplier);
  const counterparty = words(
    [movement.counterpartyName, movement.description].filter(nonNullish).join(" "),
  );

  if (supplier.some((word) => counterparty.some((other) => other === word))) {
    reasons.push("supplier");
  }

  return reasons;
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
        const { organizationId, db, userId } = this.#args;

        const verified = nonNullish(file) ? { file, ...readVerifiedFile(file) } : undefined;

        return await this._withAuth(async (tx) => {
          const { baseCurrency } = await getAccountingSetting({ tx, organizationId });

          if (values.currency !== baseCurrency && isNullish(values.exchangeRate)) {
            throw new PurchaseStatusError(
              `A purchase in ${values.currency} needs its exchange rate to ${baseCurrency}`,
            );
          }

          const [row] = await tx
            .insert(PurchasesSchema)
            .values({
              ...values,
              organizationId,
              exchangeRate: values.exchangeRate ?? 1,
              clearingAccountId:
                clearingAccountId ?? (await this.#clearingAccountId({ tx, paid: values.paid })),
            })
            .returning();

          const purchase = Schemas.SelectPurchasesSchema.parse(row);

          // The expense is booked on the day of the document, against what is owed for it.
          const posting = {
            description: purchase.description ?? purchase.supplier,
            currency: purchase.currency,
            exchangeRate: purchase.exchangeRate,
          };

          const {
            entry: { id: journalEntryId },
          } = await CreateJournalService.create({ db, userId, organizationId }).__createInTx__({
            tx,
            values: {
              entry: { validOn: purchase.issuedOn, reference: null },
              postings: [
                {
                  ...posting,
                  accountId: purchase.expenseAccountId,
                  vatRateId: purchase.vatRateId,
                  debit: purchase.amount,
                  credit: 0n,
                },
                {
                  ...posting,
                  accountId: purchase.clearingAccountId,
                  vatRateId: null,
                  debit: 0n,
                  credit: purchase.amount,
                },
              ],
            },
          });

          await tx.insert(PurchaseJournalEntriesSchema).values({
            organizationId,
            purchaseId: purchase.id,
            journalEntryId,
            type: PurchaseJournalEntryType.OPEN,
          });

          if (nonNullish(verified)) {
            await this.#storeFile({ tx, purchase, ...verified });
          }

          const [summary] = await summarizePurchases({ tx, purchases: [purchase] });

          if (summary === undefined) {
            throw new PurchaseNotFoundError("Purchase not found");
          }

          return summary;
        });
      }),
    );
  }

  // Reverses the booking of a purchase entered by mistake or with a wrong amount. Only while no
  // movement has paid any of it.
  void({ purchaseId }: { purchaseId: Purchase["id"] }): Promise<Result<Purchase>> {
    return this._withViewRefresh(() =>
      tryCatch(() =>
        this._withAuth(async (tx) => {
          const purchase = await this.#load({ tx, purchaseId, lock: "update" });

          if (purchase.status !== PurchaseStatus.OPEN) {
            throw new PurchaseStatusError(`A ${purchase.status} purchase cannot be voided`);
          }

          const settlements = await listPurchaseSettlements({ tx, purchaseIds: [purchase.id] });

          if (settlements.length > 0) {
            throw new PurchaseStatusError(
              "A purchase which a movement has paid in part cannot be voided",
            );
          }

          const [opening] = await tx
            .select({ journalEntryId: PurchaseJournalEntriesSchema.journalEntryId })
            .from(PurchaseJournalEntriesSchema)
            .where(
              and(
                eq(PurchaseJournalEntriesSchema.purchaseId, purchase.id),
                eq(PurchaseJournalEntriesSchema.type, PurchaseJournalEntryType.OPEN),
              ),
            );

          if (opening === undefined) {
            throw new PurchaseNotFoundError("The booking of the purchase was not found");
          }

          const postings = await listPostings({ tx, journalId: opening.journalEntryId });

          // The same entry with every debit and credit swapped, on the same day.
          const {
            entry: { id: journalEntryId },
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

          await tx.insert(PurchaseJournalEntriesSchema).values({
            organizationId: purchase.organizationId,
            purchaseId: purchase.id,
            journalEntryId,
            type: PurchaseJournalEntryType.VOID,
          });

          const [row] = await tx
            .update(PurchasesSchema)
            .set({ status: PurchaseStatus.VOID })
            .where(eq(PurchasesSchema.id, purchase.id))
            .returning();

          return Schemas.SelectPurchasesSchema.parse(row);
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
          organizationId: this.#args.organizationId,
          ...filters,
        });

        return await summarizePurchases({ tx, purchases });
      }),
    );
  }

  get({ purchaseId }: { purchaseId: Purchase["id"] }): Promise<Result<PurchaseSummary>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        const purchase = await this.#load({ tx, purchaseId });
        const [summary] = await summarizePurchases({ tx, purchases: [purchase] });

        if (summary === undefined) {
          throw new PurchaseNotFoundError("Purchase not found");
        }

        return summary;
      }),
    );
  }

  // The open purchases a movement could pay, the likeliest first.
  match({ movementId }: { movementId: Movement["id"] }): Promise<Result<PurchaseMatch[]>> {
    return tryCatch(() =>
      this._withAuth(async (tx) => {
        const movement = await getMovement({ tx, id: movementId });

        // Only money which left the account pays a purchase.
        if (movement.organizationId !== this.#args.organizationId || movement.amount >= 0n) {
          return [];
        }

        const purchases = await listPurchases({
          tx,
          organizationId: movement.organizationId,
          status: PurchaseStatus.OPEN,
          currency: movement.currency,
        });

        const candidates = (await summarizePurchases({ tx, purchases }))
          .map(({ purchase, remaining }) => ({
            purchase,
            remaining,
            reasons: matchPurchase({ movement, purchase, remaining }),
          }))
          .filter(({ reasons }) => reasons.includes("reference") || reasons.includes("amount"));

        const strong = (reasons: PurchaseMatch["reasons"]): boolean =>
          reasons.includes("amount") && (reasons.includes("reference") || reasons.includes("date"));

        const strongCount = candidates.filter(({ reasons }) => strong(reasons)).length;

        return candidates
          .map((candidate) => ({
            ...candidate,
            certain: strongCount === 1 && strong(candidate.reasons),
          }))
          .toSorted((a, b) => b.reasons.length - a.reasons.length);
      }),
    );
  }

  attachFile({
    purchaseId,
    file,
  }: {
    purchaseId: Purchase["id"];
    file: FileArgs;
  }): Promise<Result<PurchaseFile>> {
    return tryCatch(async () => {
      const parsed = ServicesSchema.PurchasesSchema.PurchaseFileArgsSchema.parse(file);
      const verified = readVerifiedFile(parsed);

      return await this._withAuth(async (tx) => {
        const purchase = await this.#load({ tx, purchaseId, lock: "key share" });

        return await this.#storeFile({ tx, purchase, file: parsed, ...verified });
      });
    });
  }

  readFile({
    purchaseId,
    fileId,
  }: {
    purchaseId: Purchase["id"];
    fileId: PurchaseFile["id"];
  }): Promise<Result<{ file: PurchaseFile; stream: ReadableStream<Uint8Array> }>> {
    return tryCatch(async () => {
      const file = await this._withAuth(async (tx) => {
        await this.#load({ tx, purchaseId });

        const [row] = await tx
          .select()
          .from(PurchaseFilesSchema)
          .where(
            and(eq(PurchaseFilesSchema.id, fileId), eq(PurchaseFilesSchema.purchaseId, purchaseId)),
          );

        if (row === undefined) {
          throw new PurchaseNotFoundError("File not found");
        }

        return Schemas.SelectPurchaseFilesSchema.parse(row);
      });

      const { stream } = await this.#args.storage.get({ key: purchaseFileStorageKey(file) });

      return { file, stream };
    });
  }

  removeFile({
    purchaseId,
    fileId,
  }: {
    purchaseId: Purchase["id"];
    fileId: PurchaseFile["id"];
  }): Promise<Result<PurchaseFile>> {
    return tryCatch(async () => {
      const file = await this._withAuth(async (tx) => {
        await this.#load({ tx, purchaseId, lock: "key share" });

        const [row] = await tx
          .delete(PurchaseFilesSchema)
          .where(
            and(eq(PurchaseFilesSchema.id, fileId), eq(PurchaseFilesSchema.purchaseId, purchaseId)),
          )
          .returning();

        if (row === undefined) {
          throw new PurchaseNotFoundError("File not found");
        }

        return Schemas.SelectPurchaseFilesSchema.parse(row);
      });

      // Once the row is gone for good. A file left behind is harmless, a row without file is not.
      await this.#args.storage.remove({ key: purchaseFileStorageKey(file) });

      return file;
    });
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

    if (purchase.organizationId !== this.#args.organizationId) {
      throw new PurchaseNotFoundError("Purchase not found");
    }

    return purchase;
  }

  async #clearingAccountId({ tx, paid }: { tx: Tx; paid: boolean }): Promise<string> {
    const purpose = paid ? SystemAccountPurpose.EXPENSE_CLEARING : SystemAccountPurpose.CREDITOR;
    const accounts = await getSystemAccounts({ tx, organizationId: this.#args.organizationId });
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

  async #storeFile({
    tx,
    purchase,
    file: { fileName, contentType },
    bytes,
    size,
    sha256,
  }: {
    tx: Tx;
    purchase: Purchase;
    file: FileArgs;
  } & ReturnType<typeof readVerifiedFile>): Promise<PurchaseFile> {
    const [row] = await tx
      .insert(PurchaseFilesSchema)
      .values({
        organizationId: purchase.organizationId,
        purchaseId: purchase.id,
        fileName,
        contentType,
        size,
        sha256,
      })
      .onConflictDoNothing({
        target: [PurchaseFilesSchema.purchaseId, PurchaseFilesSchema.sha256],
      })
      .returning();

    if (row === undefined) {
      throw new PurchaseFileDuplicateError("This file is already attached to the purchase");
    }

    const stored = Schemas.SelectPurchaseFilesSchema.parse(row);
    const key = purchaseFileStorageKey(stored);

    try {
      await this.#args.storage.put({ key, body: new Blob([bytes], { type: contentType }) });
    } catch (err) {
      // A failed write may have left a partial file. This key belongs only to this insert.
      await this.#args.storage.remove({ key }).catch((cleanupError: unknown) => {
        console.error("Failed to clean up an incomplete file", cleanupError);
      });
      throw err;
    }

    return stored;
  }
}
