import type { DbUserContextArgs, Tx } from "@usenullish/nullish-db";
import { ServiceContext } from "../../_service/service";
import { isArrayAtLeastOne, isNullish, nonNullish, tryCatch } from "@usenullish/nullish-common";
import {
  BankMovementStatus,
  DbMaterializedView,
  InvoiceStatus,
  WALLET_CURRENCY,
  WALLET_PARITY,
} from "@usenullish/nullish-schema/db";
import type { Records } from "@usenullish/nullish-schema/records";
import { getAccountingSetting } from "../../core/_helpers/accounting-settings";
import { listInvoicesByPaymentReferences } from "../../billing/_helpers/invoices";
import { ReconcileInvoiceService } from "../../billing/services/invoices/invoice.reconcile";
import { getBankRelation, listWallets } from "../../core/_helpers/bank-relations";
import { CreateJournalService } from "../../ledger/services/journal/journal.create";
import { insertMovementJournalEntry } from "../_helpers/movement-journal";
import {
  getMovement,
  listWalletCandidates,
  listWalletTransactionMovements,
  updateMovement,
} from "../_helpers/movements";
import { walletCounterparties } from "../_helpers/wallet-movements";
import { toPaymentReference } from "../_helpers/payment-reference";
import { prepareAccountJournal } from "./_account.reconcile";

type BankRelation = Records["Core"]["BankRelations"]["Select"];
type Movement = Records["Banking"]["Movements"]["Select"];
type PaymentReference = NonNullable<Records["Billing"]["Invoices"]["Select"]["paymentReference"]>;
type Internal = { movement: Movement; other: BankRelation };
type Transfer = Internal & { counterpart: Movement };
type Payment = { movementId: Movement["id"]; paymentReference: PaymentReference };

const PAGE_SIZE = 100;

const enabled = (wallet: BankRelation) =>
  wallet.autoReconcile && nonNullish(wallet.autoReconcileBy) && wallet.currency === WALLET_CURRENCY;

export class ReconcileWalletService extends ServiceContext {
  readonly #args: DbUserContextArgs;
  readonly #bankRelation: BankRelation;

  private constructor({
    bankRelation,
    ...args
  }: DbUserContextArgs & { bankRelation: BankRelation }) {
    super(args);

    this.#args = args;
    this.#bankRelation = bankRelation;
  }

  static create(args: DbUserContextArgs & { bankRelation: BankRelation }): ReconcileWalletService {
    return new this(args);
  }

  async reconcile(): Promise<number> {
    const { organizationId, walletChainId, version } = this.#bankRelation;
    if (!enabled(this.#bankRelation)) {
      return 0;
    }

    const wallets = await this._withAuth(async (tx) => {
      const { baseCurrency } = await getAccountingSetting({ tx, organizationId });
      if (baseCurrency !== WALLET_PARITY.baseCurrency) {
        return [];
      }

      return (await listWallets({ tx, organizationId })).filter(
        (wallet) => wallet.walletChainId === walletChainId,
      );
    });

    if (wallets.length === 0) {
      return 0;
    }

    let after: Movement | undefined;
    let reconciled = 0;
    let posted = false;

    // Each booking commits independently, so a closed period cannot undo earlier matches.
    try {
      for (;;) {
        const { movements, matches } = await this._withAuth((tx) =>
          this.#candidates({ tx, wallets, after }),
        );

        for (const match of matches) {
          const result =
            "invoiceId" in match
              ? await ReconcileInvoiceService.create({
                  ...this.#args,
                  invoiceId: match.invoiceId,
                }).reconcile({
                  movementId: match.movementId,
                  exchangeRate: WALLET_PARITY.exchangeRate,
                  exactOnly: true,
                  bankRelationVersion: version,
                  refresh: false,
                })
              : await tryCatch(() =>
                  this._withAuth((tx) => this.#bookTransfer({ tx, transfer: match })),
                );

          if (result.status === "error") {
            console.error(result.err);
          } else if (nonNullish(result.result)) {
            reconciled++;
            posted ||= result.result.status === BankMovementStatus.RECONCILED;
          }
        }

        if (movements.length < PAGE_SIZE) {
          return reconciled;
        }

        after = movements.at(-1);
      }
    } finally {
      if (posted) {
        void this._refreshView({
          view: DbMaterializedView.Ledger.AccountBalances.AccountBalancesMaterializedView,
        });
      }
    }
  }

  async #candidates({ tx, wallets, after }: { tx: Tx; wallets: BankRelation[]; after?: Movement }) {
    const { id: bankRelationId, organizationId } = this.#bankRelation;
    const movements = await listWalletCandidates({ tx, bankRelationId, after, limit: PAGE_SIZE });
    const { internal, incoming } = classifyMovements({
      wallet: this.#bankRelation,
      wallets,
      movements,
    });
    const transfers = await matchTransfers({ tx, wallet: this.#bankRelation, internal });

    const paymentReferences = [...new Set(incoming.map((payment) => payment.paymentReference))];
    const invoices = isArrayAtLeastOne(paymentReferences)
      ? await listInvoicesByPaymentReferences({
          tx,
          organizationId,
          paymentReferences,
          statuses: [InvoiceStatus.OPEN],
        })
      : [];
    const byReference = new Map(invoices.map((invoice) => [invoice.paymentReference, invoice.id]));
    const payments = incoming.flatMap(({ movementId, paymentReference }) => {
      const invoiceId = byReference.get(paymentReference);
      return isNullish(invoiceId) ? [] : [{ movementId, invoiceId }];
    });

    return { movements, matches: [...transfers, ...payments] };
  }

  async #bookTransfer({ tx, transfer }: { tx: Tx; transfer: Transfer }) {
    const { movement, counterpart, other } = transfer;
    const bankRelation = this.#bankRelation;

    // Concurrent syncs may start on opposite sides. Always lock the movements in the same order.
    const pair = [movement, counterpart].sort((a, b) => a.id.localeCompare(b.id));
    for (const { id, version } of pair) {
      const current = await getMovement({ tx, id, lock: "no key update" });
      if (current.status !== BankMovementStatus.UNRECONCILED || current.version !== version) {
        return;
      }
    }

    for (const { id, version } of [bankRelation, other]) {
      const current = await getBankRelation({ tx, id, lock: "share" });
      if (!enabled(current) || current.version !== version) {
        return;
      }
    }

    if (bankRelation.accountId === other.accountId) {
      for (const { id } of pair) {
        await updateMovement({
          tx,
          movementId: id,
          values: { status: BankMovementStatus.IGNORED },
        });
      }
      return { status: BankMovementStatus.IGNORED };
    }

    const { organizationId } = movement;
    const {
      entry: { id: journalEntryId },
    } = await CreateJournalService.create({ ...this.#args, organizationId }).__createInTx__({
      tx,
      values: prepareAccountJournal({
        movement,
        bankRelation,
        accountId: other.accountId,
        description: null,
        exchangeRate: WALLET_PARITY.exchangeRate,
      }),
    });

    for (const { id } of pair) {
      await insertMovementJournalEntry({ tx, organizationId, movementId: id, journalEntryId });
      await updateMovement({
        tx,
        movementId: id,
        values: { status: BankMovementStatus.RECONCILED },
      });
    }

    return { status: BankMovementStatus.RECONCILED };
  }
}

const classifyMovements = ({
  wallet,
  wallets,
  movements,
}: {
  wallet: BankRelation;
  wallets: BankRelation[];
  movements: Movement[];
}) => {
  const counterparty = walletCounterparties(wallets);
  const sibling = wallets.find(
    ({ walletAddress, id }) => walletAddress === wallet.walletAddress && id !== wallet.id,
  );
  const internal: Internal[] = [];
  const incoming: Payment[] = [];

  for (const movement of movements) {
    const { bankReference, counterpartyName, creditorReference, amount } = movement;
    if (isNullish(bankReference) || isNullish(counterpartyName)) {
      continue;
    }

    // An internal transfer stays internal even if the other wallet has opted out or has yet to sync.
    const { savings, owned } = counterparty({
      chainId: wallet.walletChainId,
      address: counterpartyName,
    });
    if (wallet.walletSavings && !savings) {
      continue;
    }

    if (savings || nonNullish(owned)) {
      const other = savings ? sibling : owned?.find((relation) => !relation.walletSavings);
      if (nonNullish(other) && enabled(other)) {
        internal.push({ movement, other });
      }
      continue;
    }

    if (movement.walletEvent === "transfer" && amount > 0n && nonNullish(creditorReference)) {
      const paymentReference = toPaymentReference({ creditorReference });
      if (nonNullish(paymentReference)) {
        incoming.push({ movementId: movement.id, paymentReference });
      }
    }
  }

  return { internal, incoming };
};

const matchTransfers = async ({
  tx,
  wallet,
  internal,
}: {
  tx: Tx;
  wallet: BankRelation;
  internal: Internal[];
}): Promise<Transfer[]> => {
  if (internal.length === 0) {
    return [];
  }

  const ids = new Set(internal.map(({ other }) => other.id));
  if (wallet.walletSavings || internal.some(({ other }) => other.walletSavings)) {
    ids.add(wallet.id);
  }

  const transactions = await listWalletTransactionMovements({
    tx,
    bankRelationIds: [...ids],
    bankReferences: [
      ...new Set(internal.map(({ movement }) => movement.bankReference).filter(nonNullish)),
    ],
  });
  const byTransaction = Map.groupBy(transactions, (movement) => movement.bankReference);
  const transfers: Transfer[] = [];

  for (const { movement, other } of internal) {
    const legs = byTransaction.get(movement.bankReference) ?? [];
    if (!wallet.walletSavings && !other.walletSavings) {
      // The hash covers chain, transaction, both addresses, amount and occurrence. It is unique per wallet.
      const counterpart = legs.find(
        (leg) =>
          leg.bankRelationId === other.id &&
          leg.walletEvent === "transfer" &&
          leg.counterpartyName === wallet.walletAddress &&
          leg.dedupeHash === movement.dedupeHash &&
          leg.amount === -movement.amount,
      );
      if (counterpart?.status === BankMovementStatus.UNRECONCILED) {
        transfers.push({ movement, counterpart, other });
      }
      continue;
    }

    // Savings events have no common log index. Require an unambiguous match in both directions,
    // including movements on another page or already reconciled manually.
    const matches = legs.filter(
      (leg) => leg.bankRelationId === other.id && isSavingsPair(movement, leg),
    );
    const [counterpart] = matches;
    if (matches.length !== 1 || counterpart?.status !== BankMovementStatus.UNRECONCILED) {
      continue;
    }

    const reverse = legs.filter(
      (leg) => leg.bankRelationId === wallet.id && isSavingsPair(leg, counterpart),
    );
    if (reverse.length === 1) {
      transfers.push({ movement, counterpart, other });
    }
  }
  return transfers;
};

const isSavingsPair = (a: Movement, b: Movement): boolean => {
  if (a.amount !== -b.amount) {
    return false;
  }

  const [transfer, savings] = a.walletEvent === "transfer" ? [a, b] : [b, a];
  return (
    transfer.walletEvent === "transfer" &&
    transfer.counterpartyName === savings.counterpartyName &&
    (savings.amount > 0n ? savings.walletEvent === "Saved" : savings.walletEvent === "Withdrawn")
  );
};
