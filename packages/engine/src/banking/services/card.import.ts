import type { DbUserContextArgs, Tx } from "@usenullish/nullish-db";
import {
  assertArrayAtLeastOne,
  assertNonNullish,
  convertStringToUlps,
  isNullish,
  nonNullish,
  type Result,
  tryCatch,
} from "@usenullish/nullish-common";
import { CryptoHasher as BunCryptoHasher } from "bun";
import { CURRENCY_VALUE_PRECISION } from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import { listCurrencies } from "@usenullish/nullish-queries";
import { EngineError } from "../../errors";
import { ServiceContext } from "../../_service/service";
import { getBankRelation } from "../../core/_helpers/bank-relations";
import { type CardCsvTransaction, parseCardCsv } from "../_helpers/card-csv";
import { insertNotConflictingNewMovements, listCardBalances } from "../_helpers/movements";
import { type CardMovement, pendingCardMovements } from "../_helpers/card-import";
import { insertNotConflictingNewStatement } from "../_helpers/statements";

type BankRelation = Records["Core"]["BankRelations"]["Select"];
type Currency = Records["Core"]["Currencies"]["Select"];
type InsertMovement = Records["Banking"]["Movements"]["Insert"];
type ImportCardTransactionsArgs = Services["Banking"]["ImportCardTransactions"]["Args"];
type ImportCardTransactionsResult = Services["Banking"]["ImportCardTransactions"]["Result"];

type ImportCardTransactionsServiceArgs = DbUserContextArgs & {
  bankRelationId: BankRelation["id"];
};

class CardRequiredError extends EngineError {}
class CardCurrencyMismatchError extends EngineError {}
class CardInvalidAmountError extends EngineError {}
class CardImportConflictError extends EngineError {}

const BATCH_SIZE = 500;
const AMOUNT_LIMIT = 10n ** BigInt(CURRENCY_VALUE_PRECISION);

// Imports the transactions of a credit card as bank movements, from the CSV export of its issuer
// or from transactions the caller read itself. A card has no statement with balances: each import
// is one statement which continues from what the card owed before it.
export class ImportCardTransactionsService extends ServiceContext {
  readonly #bankRelationId: BankRelation["id"];

  private constructor({ bankRelationId, ...rest }: ImportCardTransactionsServiceArgs) {
    super(rest);

    this.#bankRelationId = bankRelationId;
  }

  static create(args: ImportCardTransactionsServiceArgs): ImportCardTransactionsService {
    return new this(args);
  }

  import(args: ImportCardTransactionsArgs): Promise<Result<ImportCardTransactionsResult>> {
    return tryCatch(async () => {
      const { source, dryRun } =
        ServicesSchema.BankingSchema.ImportCardTransactionsArgsSchema.parse(args);

      const parsed =
        source.type === "csv"
          ? parseCardCsv(source)
          : {
              preset: undefined,
              transactions: source.transactions,
              skipped: 0,
              cardLast4: undefined,
              referenceIsId: true,
            };

      return await this._withAuth(async (tx) => {
        // Locked, so that two imports of the same card cannot both continue from the same balance.
        const card = await getBankRelation({ tx, id: this.#bankRelationId, lock: "update" });

        if (isNullish(card.cardLast4)) {
          throw new CardRequiredError("Only a credit card can import card transactions");
        }

        if (nonNullish(parsed.cardLast4) && parsed.cardLast4 !== card.cardLast4) {
          throw new CardRequiredError("The transactions in this file are for a different card");
        }

        const foreignCodes = new Set(
          parsed.transactions.map((t) => t.foreignCurrency).filter(nonNullish),
        );
        const currencies = await listCurrencies({ tx, codes: [card.currency, ...foreignCodes] });
        const byCode = new Map(currencies.map((currency) => [currency.code, currency]));
        const currency = byCode.get(card.currency);
        assertNonNullish(currency);

        const movements = this.#withDedupeHashes(
          parsed.transactions.map((transaction) =>
            this.#toMovement({ transaction, currency, byCode }),
          ),
        );

        const pending = await pendingCardMovements({
          tx,
          bankRelationId: card.id,
          movements,
          referenceIsId: parsed.referenceIsId,
        });
        const balances = await listCardBalances({ tx, bankRelationIds: [card.id] });
        const openingBalance = balances.get(card.id)?.amount ?? 0n;
        const total = pending.reduce((acc, { amount }) => acc + amount, 0n);
        const closingBalance = openingBalance + total;
        if (closingBalance <= -AMOUNT_LIMIT || closingBalance >= AMOUNT_LIMIT) {
          throw new CardInvalidAmountError("The card balance exceeds the supported range");
        }

        const dates = pending.map(({ bookedOn }) => bookedOn.getTime());
        const period =
          dates.length === 0
            ? null
            : { startOn: new Date(Math.min(...dates)), endOn: new Date(Math.max(...dates)) };

        if (!dryRun && nonNullish(period)) {
          await this.#insert({ tx, card, pending, period, openingBalance, closingBalance });
        }

        return {
          preset: parsed.preset,
          dryRun,
          transactions: {
            inserted: pending.length,
            existing: movements.length - pending.length,
            skipped: parsed.skipped,
          },
          period,
          total,
          closingBalance,
        };
      });
    });
  }

  #toMovement({
    transaction,
    currency,
    byCode,
  }: {
    transaction: CardCsvTransaction;
    currency: Currency;
    byCode: Map<Currency["code"], Currency>;
  }): Omit<CardMovement, "dedupeHash"> {
    const {
      bookedOn,
      valueOn,
      description,
      reference,
      foreignAmount,
      foreignCurrency,
      feesAmount,
    } = transaction;

    if (nonNullish(transaction.currency) && transaction.currency !== currency.code) {
      throw new CardCurrencyMismatchError(
        `The transaction of ${bookedOn.toISOString().slice(0, 10)} is in ${transaction.currency}, the card is in ${currency.code}`,
      );
    }

    const amount = this.#toUlps({ amount: transaction.amount, currency });

    if (amount === 0n) {
      throw new CardInvalidAmountError(
        `The transaction "${description}" of ${bookedOn.toISOString().slice(0, 10)} has no amount`,
      );
    }

    if (isNullish(foreignAmount) !== isNullish(foreignCurrency)) {
      throw new CardInvalidAmountError("A foreign amount and its currency must be given together");
    }

    // An amount in a currency unknown to the instance is left out, like for a bank statement.
    const foreign = nonNullish(foreignCurrency) ? byCode.get(foreignCurrency) : undefined;
    const hasForeign =
      nonNullish(foreign) && nonNullish(foreignAmount) && foreign.code !== currency.code;

    return {
      bookedOn,
      valueOn: valueOn ?? null,
      amount,
      counterpartyName: description,
      bankReference: reference ?? null,
      foreignAmount: hasForeign ? this.#toUlps({ amount: foreignAmount, currency: foreign }) : null,
      foreignCurrency: hasForeign ? foreign.code : null,
      bankFeesAmount: nonNullish(feesAmount)
        ? this.#toUlps({ amount: feesAmount, currency })
        : null,
      bankFeesCurrency: nonNullish(feesAmount) ? currency.code : null,
    };
  }

  #toUlps({
    amount,
    currency: { code, decimals },
  }: {
    amount: string;
    currency: Currency;
  }): bigint {
    const ulps = convertStringToUlps({ amount, decimals });

    if (typeof ulps !== "bigint" || ulps <= -AMOUNT_LIMIT || ulps >= AMOUNT_LIMIT) {
      throw new CardInvalidAmountError(
        `${amount} is not an amount in ${code}, which has ${decimals} decimals`,
      );
    }

    return ulps;
  }

  // Two purchases can be exactly the same, e.g. two coffees at the same place on the same day.
  // Counting them in the order of the import keeps their hashes apart, while giving each one the
  // same hash when the same transactions are imported again.
  #withDedupeHashes(movements: Omit<CardMovement, "dedupeHash">[]): CardMovement[] {
    const occurrences = new Map<string, number>();

    return movements.map((movement) => {
      const key = JSON.stringify([
        movement.bookedOn.toISOString(),
        movement.valueOn?.toISOString() ?? null,
        `${movement.amount}`,
        movement.counterpartyName,
        movement.bankReference,
        `${movement.foreignAmount ?? ""}`,
        movement.foreignCurrency,
        `${movement.bankFeesAmount ?? ""}`,
      ]);
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);

      return {
        ...movement,
        dedupeHash: new BunCryptoHasher("sha256")
          .update(JSON.stringify({ card: true, movement: key, occurrence }))
          .digest("hex"),
      };
    });
  }

  async #insert({
    tx,
    card: { organizationId, currency },
    pending,
    period: { startOn, endOn },
    openingBalance,
    closingBalance,
  }: {
    tx: Tx;
    card: BankRelation;
    pending: CardMovement[];
    period: { startOn: Date; endOn: Date };
    openingBalance: bigint;
    closingBalance: bigint;
  }): Promise<void> {
    // The same set of new transactions is the same statement.
    const id = new BunCryptoHasher("sha256")
      .update(JSON.stringify(pending.map(({ dedupeHash }) => dedupeHash).toSorted()))
      .digest("hex");

    const statement = await insertNotConflictingNewStatement({
      tx,
      values: {
        organizationId,
        bankRelationId: this.#bankRelationId,
        bankMessageId: id,
        bankStatementId: id,
        startOn,
        endOn,
        openingBalance,
        closingBalance,
        currency,
      },
    });

    if (isNullish(statement)) {
      throw new CardImportConflictError("These transactions conflicted with a previous import");
    }

    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      const values: InsertMovement[] = pending
        .slice(offset, offset + BATCH_SIZE)
        .map((movement) => ({
          ...movement,
          organizationId,
          bankRelationId: this.#bankRelationId,
          statementId: statement.id,
          currency,
        }));
      assertArrayAtLeastOne(values);

      const inserted = await insertNotConflictingNewMovements({ tx, values });

      if (inserted.length !== values.length) {
        throw new CardImportConflictError("A transaction conflicted with a previous import");
      }
    }
  }
}
