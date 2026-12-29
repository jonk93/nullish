import { type InvoiceServiceArgs } from "./_invoice";
import { nonNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import type { Tx } from "@usenullish/nullish-db";
import {
  BankMovementStatus,
  EXCHANGE_RATE_ONE,
  InvoiceStatus,
  isPaymentWallet,
  toWalletAmount,
  WALLET_CURRENCY,
  WALLET_PARITY,
} from "@usenullish/nullish-schema/db";
import { type Records } from "@usenullish/nullish-schema/records";
import {
  InvoiceWithPaymentService,
  type PaymentContext,
  type PaymentSettlement,
} from "./_invoice.with-payment";
import type { Services } from "@usenullish/nullish-schema/services";
import { getCurrency } from "@usenullish/nullish-queries";
import { toBaseAmount } from "../../../_utils/currency";
import { insertMovementJournalEntry } from "../../../banking/_helpers/movement-journal";
import {
  getMovement,
  movementExchangeRate,
  updateMovement,
} from "../../../banking/_helpers/movements";
import { toPaymentReference } from "../../../banking/_helpers/payment-reference";
import { EngineError } from "../../../errors";

type SelectMovement = Records["Banking"]["Movements"]["Select"];

type Payment = Pick<Services["Invoices"]["Pay"]["Args"], "amount" | "currency" | "exchangeRate"> & {
  settlement?: PaymentSettlement;
};

interface ReconcileInvoiceArgs {
  movementId: SelectMovement["id"];
  exchangeRate?: number;
}

interface ExactInvoiceArgs extends ReconcileInvoiceArgs {
  exactOnly: true;
  bankRelationVersion: Records["Core"]["BankRelations"]["Select"]["version"];
  refresh?: boolean;
}

type ReconcileArgs = ExactInvoiceArgs | (ReconcileInvoiceArgs & { exactOnly?: false });

class MovementAlreadyReconciledError extends EngineError {}
class MovementNotIncomingError extends EngineError {}
class MovementWithoutValueError extends EngineError {}

export class ReconcileInvoiceService extends InvoiceWithPaymentService {
  private constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  static create(args: InvoiceServiceArgs): ReconcileInvoiceService {
    return new this(args);
  }

  reconcile(args: ExactInvoiceArgs): Promise<Result<SelectMovement | undefined>>;
  reconcile(args: ReconcileInvoiceArgs & { exactOnly?: false }): Promise<Result<SelectMovement>>;
  reconcile(args: ReconcileArgs): Promise<Result<SelectMovement | undefined>> {
    const run = () =>
      tryCatch(() => this._withAuthAndStream((tx) => this.#reconcile({ tx, args })));
    return args.exactOnly && args.refresh === false ? run() : this._withViewRefresh(run);
  }

  async #reconcile({
    tx,
    args,
  }: {
    tx: Tx;
    args: ReconcileArgs;
  }): Promise<SelectMovement | undefined> {
    const { movementId, exchangeRate } = args;
    const movement = await getMovement({ tx, id: movementId, lock: "no key update" });
    if (args.exactOnly && movement.status !== BankMovementStatus.UNRECONCILED) {
      return;
    }
    this.#assertMovement({ movement });

    const invoice = await this._loadInvoice({ tx });
    if (args.exactOnly && invoice.status !== InvoiceStatus.OPEN) {
      return;
    }

    const context = await this._loadPaymentContext({
      tx,
      invoice,
      bankRelationId: movement.bankRelationId,
    });

    // A manual payment could have changed the balance since the wallet sync found a candidate.
    // Compare the exact token amount before rounding to the invoice currency.
    if (args.exactOnly && !this.#matches({ args, context, movement })) {
      return;
    }

    const { journalEntryId } = await this._pay({
      tx,
      context,
      ...(await this.#preparePayment({ tx, context, movement, exchangeRate })),
      validOn: movement.bookedOn,
    });

    await insertMovementJournalEntry({
      tx,
      organizationId: movement.organizationId,
      movementId,
      journalEntryId,
    });

    return await updateMovement({
      tx,
      movementId,
      values: { status: BankMovementStatus.RECONCILED },
    });
  }

  #matches({
    args,
    context: { bankRelation, baseCurrency, payData, invoice },
    movement,
  }: {
    args: ExactInvoiceArgs;
    context: PaymentContext;
    movement: SelectMovement;
  }): boolean {
    return (
      bankRelation?.autoReconcile === true &&
      nonNullish(bankRelation.autoReconcileBy) &&
      bankRelation.version === args.bankRelationVersion &&
      isPaymentWallet(bankRelation) &&
      movement.walletEvent === "transfer" &&
      movement.currency === WALLET_CURRENCY &&
      baseCurrency.code === WALLET_PARITY.baseCurrency &&
      args.exchangeRate === WALLET_PARITY.exchangeRate &&
      movement.organizationId === invoice.organizationId &&
      nonNullish(movement.creditorReference) &&
      toPaymentReference({ creditorReference: movement.creditorReference }) ===
        invoice.paymentReference &&
      movement.amount ===
        toWalletAmount({
          currency: invoice.currency,
          amount: payData.invoiceTotal - payData.alreadyReceivedPaymentsTotal,
        })
    );
  }

  #assertMovement({ movement }: { movement: SelectMovement }) {
    if (movement.status !== BankMovementStatus.UNRECONCILED) {
      throw new MovementAlreadyReconciledError(
        `Bank movement ${movement.id} is ${movement.status} and cannot be reconciled`,
      );
    }

    if (movement.amount <= 0n) {
      throw new MovementNotIncomingError(
        `Bank movement ${movement.id} is not an incoming payment and cannot pay an invoice`,
      );
    }
  }

  async #preparePayment({
    tx,
    context: {
      invoice,
      baseCurrency: { code: baseCurrency, decimals: baseDecimals },
    },
    movement,
    exchangeRate: rate,
  }: {
    tx: Tx;
    context: PaymentContext;
    movement: SelectMovement;
    exchangeRate: ReconcileInvoiceArgs["exchangeRate"];
  }): Promise<Payment> {
    const { id, amount, currency } = movement;
    const exchangeRate = movementExchangeRate({ movement, baseCurrency, exchangeRate: rate });
    if (currency === baseCurrency || invoice.currency !== baseCurrency) {
      return { amount, currency, exchangeRate };
    }

    const { decimals } = await getCurrency({ tx, code: currency });

    const baseAmount = toBaseAmount({
      amount,
      exchangeRate,
      decimalsShift: baseDecimals - decimals,
    });

    if (baseAmount <= 0n) {
      throw new MovementWithoutValueError(
        `Bank movement ${id} is worth less than the smallest unit of ${baseCurrency}`,
      );
    }

    return {
      amount: baseAmount,
      currency: baseCurrency,
      exchangeRate: EXCHANGE_RATE_ONE,
      settlement: { amount, currency, exchangeRate },
    };
  }
}
