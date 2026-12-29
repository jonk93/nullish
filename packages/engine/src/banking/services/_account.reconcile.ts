import { type Result, tryCatch } from "@usenullish/nullish-common";
import { BankMovementStatus } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import type { Services } from "@usenullish/nullish-schema/services";
import { MovementService, type MovementServiceArgs } from "./_movement";
import { movementExchangeRate } from "../_helpers/movements";
import { getAccountingSetting } from "../../core/_helpers/accounting-settings";
import { getBankRelation } from "../../core/_helpers/bank-relations";
import { CreateJournalService } from "../../ledger/services/journal/journal.create";
import { type CreateJournalValues } from "../../ledger/services/journal/_journal.create";
import { insertMovementJournalEntry } from "../_helpers/movement-journal";

type BankRelation = Records["Core"]["BankRelations"]["Select"];
type Movement = Records["Banking"]["Movements"]["Select"];

type ReconcileWithAccountArgs = Omit<
  Extract<Services["Banking"]["ReconcileMovement"]["Args"], { type: "account" }>,
  "type"
>;

export class ReconcileAccountService extends MovementService {
  readonly #args: MovementServiceArgs;

  private constructor(args: MovementServiceArgs) {
    super(args);

    this.#args = args;
  }

  static create(args: MovementServiceArgs): ReconcileAccountService {
    return new this(args);
  }

  reconcile(args: ReconcileWithAccountArgs): Promise<Result<Movement>> {
    return this._withViewRefresh(async () => {
      return await this.#reconcile(args);
    });
  }

  #reconcile({
    accountId,
    description,
    vatRateId,
    exchangeRate: rate,
  }: ReconcileWithAccountArgs): Promise<Result<Movement>> {
    return tryCatch(async () => {
      return await this._withAuthAndStream(async (tx) => {
        const movement = await this._loadMovement({ tx });

        this._assertMovementUnreconciled({ movement });

        const { baseCurrency } = await getAccountingSetting({
          tx,
          organizationId: movement.organizationId,
        });
        const exchangeRate = movementExchangeRate({
          baseCurrency,
          movement,
          exchangeRate: rate,
        });

        const bankRelation = await getBankRelation({
          tx,
          id: movement.bankRelationId,
        });

        const { db, userId } = this.#args;

        const journalService = CreateJournalService.create({
          db,
          userId,
          organizationId: movement.organizationId,
        });

        const {
          entry: { id: journalEntryId },
        } = await journalService.__createInTx__({
          tx,
          values: prepareAccountJournal({
            movement,
            bankRelation,
            accountId,
            description,
            vatRateId,
            exchangeRate,
          }),
        });

        await insertMovementJournalEntry({
          tx,
          organizationId: movement.organizationId,
          movementId: movement.id,
          journalEntryId,
        });

        return await this._updateMovementStatus({
          tx,
          movementId: movement.id,
          status: BankMovementStatus.RECONCILED,
        });
      });
    });
  }
}

export const prepareAccountJournal = ({
  movement: { amount, currency, bookedOn },
  bankRelation,
  accountId,
  description,
  vatRateId,
  exchangeRate,
}: {
  movement: Movement;
  bankRelation: BankRelation;
  exchangeRate: number;
} & Pick<
  ReconcileWithAccountArgs,
  "accountId" | "description" | "vatRateId"
>): CreateJournalValues => {
  const incoming = amount > 0n;
  const value = incoming ? amount : -amount;

  const posting = {
    description,
    currency,
    exchangeRate,
    vatRateId: null,
  };

  return {
    entry: {
      validOn: bookedOn,
      reference: null,
    },
    postings: [
      {
        ...posting,
        accountId: bankRelation.accountId,
        debit: incoming ? value : 0n,
        credit: incoming ? 0n : value,
      },
      {
        ...posting,
        accountId,
        vatRateId: vatRateId ?? null,
        debit: incoming ? 0n : value,
        credit: incoming ? value : 0n,
      },
    ],
  };
};
