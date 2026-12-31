import {
  type InvoiceData,
  InvoiceService,
  type InvoiceServiceArgs,
  type InvoiceSystemAccounts,
} from "./_invoice";
import { assertNonNullish, isNullish, nonNullish, type Option } from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import type { Tx } from "@usenullish/nullish-db";
import {
  InvoiceStatus,
  isPaymentAccount,
  InvoiceJournalEntryType,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import { insertInvoiceJournalEntry } from "../../_helpers/invoice-journal";
import { getBankRelation } from "../../../core/_helpers/bank-relations";
import {
  balanceInvoicePostings,
  loadInvoiceValuation,
  type InvoiceValuation,
} from "../../_helpers/invoice-currency";
import { EngineError } from "../../../errors";

type Invoice = Records["Billing"]["Invoices"]["Select"];

type JournalEntrySelect = Records["Ledger"]["JournalEntries"]["Select"];
type SystemAccount = Records["Ledger"]["SystemAccounts"]["Select"];
type Account = Records["Ledger"]["Accounts"]["Select"];
type BankRelation = Records["Core"]["BankRelations"]["Select"];
type SystemAccountsByPurpose = Record<SystemAccountPurpose, Option<SystemAccount>>;

interface PaySystemAccounts extends InvoiceSystemAccounts {
  bank: SystemAccount;
  shortTermDebts: SystemAccount;
  roundingDifferences: SystemAccount;
  exchangeRate: { losses: SystemAccount; gain: SystemAccount };
}

// What the bank account received, when it is not in the currency of the invoice. The payment then holds
// its value in the currency of the invoice.
export interface PaymentSettlement {
  amount: bigint;
  currency: string;
  exchangeRate: number;
}

interface PayData extends InvoiceData {
  accounts: Omit<PaySystemAccounts, "bank"> & {
    bank: { accountId: Account["id"] };
  };
  valuation: InvoiceValuation;
}

export interface PaymentContext {
  invoice: Invoice;
  bankRelation: Option<BankRelation>;
  baseCurrency: Records["Core"]["Currencies"]["Select"];
  payData: PayData;
}

class InvoiceBankRelationMismatchError extends EngineError {}
class InvoicePayCurrencyMismatchError extends EngineError {}
class InvoicePayExchangeRateMismatchError extends EngineError {}

export abstract class InvoiceWithPaymentService extends InvoiceService {
  protected constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  protected async _loadPaymentContext({
    tx,
    invoice,
    bankRelationId,
  }: {
    tx: Tx;
    invoice: Invoice;
    bankRelationId: Services["Invoices"]["Pay"]["Args"]["bankRelationId"];
  }): Promise<PaymentContext> {
    this._assertInvoiceStatus({ invoice, status: InvoiceStatus.OPEN });

    const { organizationId } = invoice;
    const [bankRelation, postings, systemAccounts, methods, valuation] = await Promise.all([
      isNullish(bankRelationId)
        ? undefined
        : getBankRelation({ tx, id: bankRelationId, lock: "share" }),
      this._loadPostings({ tx, invoiceId: invoice.id }),
      this._loadSystemAccounts({ tx, organizationId }),
      this._loadVatMethods({ tx, invoice }),
      loadInvoiceValuation({ tx, invoice }),
    ]);

    if (nonNullish(bankRelation) && bankRelation.organizationId !== organizationId) {
      throw new InvoiceBankRelationMismatchError(
        `Bank relation ${bankRelation.id} does not belong to the organization of invoice ${invoice.id}`,
      );
    }

    if (nonNullish(bankRelation) && !isPaymentAccount(bankRelation)) {
      throw new InvoiceBankRelationMismatchError(
        "Select a bank account or a payment wallet for this invoice",
      );
    }

    const invoiceAccounts = this.#assertAndMapSystemAccounts({ systemAccounts, organizationId });
    const vatAccounts = this._assertAndMapVatSystemAccounts({
      systemAccounts,
      organizationId,
      methods,
      invoice,
      postings,
    });

    const payData: PayData = {
      ...this._assertAndMapInvoiceData({ invoice, invoiceAccounts, postings, vatAccounts }),
      accounts: {
        ...invoiceAccounts,
        bank: { accountId: bankRelation?.accountId ?? invoiceAccounts.bank.accountId },
      },
      valuation,
    };

    return { invoice, bankRelation, baseCurrency: valuation.baseCurrency, payData };
  }

  protected async _pay({
    tx,
    context: { invoice, payData, baseCurrency },
    settlement,
    ...args
  }: Services["Invoices"]["Pay"]["Args"] & {
    tx: Tx;
    context: PaymentContext;
    settlement?: PaymentSettlement;
  }): Promise<{
    invoice: Invoice;
    journalEntryId: JournalEntrySelect["id"];
  }> {
    const payment = ServicesSchema.InvoicesSchema.PayInvoiceArgsSchema.parse(args);
    this.#assertCurrency({ invoice, payment });
    this.#assertExchangeRate({ payment, baseCurrency: baseCurrency.code });

    const { accounts, valuation } = payData;
    const { postings, excess, fullyPaid, gain } = this._prepareSettlement({
      invoice,
      data: payData,
      valuation,
      payment,
    });
    const { currency, exchangeRate, amount } = settlement ?? payment;
    postings.unshift({
      accountId: accounts.bank.accountId,
      description: null,
      debit: amount,
      credit: 0n,
      vatRateId: null,
      currency,
      exchangeRate,
    });
    if (excess > 0n) {
      postings.push({
        accountId: accounts.shortTermDebts.accountId,
        clientId: invoice.clientId,
        description: null,
        debit: 0n,
        credit: excess,
        vatRateId: null,
        currency: payment.currency,
        exchangeRate: payment.exchangeRate,
      });
    }

    const {
      entry: { id: journalEntryId },
    } = await this._createJournal({
      tx,
      journal: {
        entry: {
          organizationId: invoice.organizationId,
          validOn: payment.validOn ?? new Date(),
          reference: null,
        },
        postings: balanceInvoicePostings({
          postings,
          valuation,
          gain,
          rounding: accounts.roundingDifferences,
          gains: accounts.exchangeRate.gain,
          losses: accounts.exchangeRate.losses,
        }),
      },
    });

    await insertInvoiceJournalEntry({
      tx,
      organizationId: invoice.organizationId,
      journalEntryId,
      invoiceId: invoice.id,
      entryType: InvoiceJournalEntryType.PAYMENT,
    });

    if (!fullyPaid) {
      return { invoice, journalEntryId };
    }

    const paidInvoice = await this._updateInvoiceStatus({
      tx,
      invoiceId: invoice.id,
      status: InvoiceStatus.PAID,
    });

    return { invoice: paidInvoice, journalEntryId };
  }

  #assertAndMapSystemAccounts({
    systemAccounts: {
      debtor: accountsReceivable,
      bank_account: bankAccount,
      creditor: shortTermDebtsAccount,
      rounding_differences: roundingDifferences,
      exchange_rate_losses: exchangeRateLosses,
      exchange_rate_gains: exchangeRateGains,
    },
    organizationId,
  }: {
    systemAccounts: SystemAccountsByPurpose;
  } & Pick<Invoice, "organizationId">): PaySystemAccounts {
    assertNonNullish(
      accountsReceivable,
      `Organization ${organizationId} has no debtor system account`,
    );

    assertNonNullish(
      bankAccount,
      `Organization ${organizationId} has no bank_account system account`,
    );

    assertNonNullish(
      shortTermDebtsAccount,
      `Organization ${organizationId} has no creditor system account`,
    );

    assertNonNullish(
      roundingDifferences,
      `Organization ${organizationId} has no rounding_differences system account`,
    );

    assertNonNullish(
      exchangeRateLosses,
      `Organization ${organizationId} has no exchange_rate_losses system account`,
    );

    assertNonNullish(
      exchangeRateGains,
      `Organization ${organizationId} has no exchange_rate_gains system account`,
    );

    return {
      receivable: accountsReceivable,
      bank: bankAccount,
      shortTermDebts: shortTermDebtsAccount,
      roundingDifferences,
      exchangeRate: { losses: exchangeRateLosses, gain: exchangeRateGains },
    };
  }

  #assertCurrency({
    invoice: { currency: invoiceCurrency },
    payment: { currency: paymentCurrency },
  }: {
    invoice: Invoice;
    payment: Services["Invoices"]["Pay"]["Args"];
  }) {
    if (paymentCurrency !== invoiceCurrency) {
      throw new InvoicePayCurrencyMismatchError(
        `Payment currency (${paymentCurrency}) must match invoice currency (${invoiceCurrency})`,
      );
    }
  }

  #assertExchangeRate({
    payment: { currency: paymentCurrency, exchangeRate: paymentExchangeRate },
    baseCurrency,
  }: {
    payment: Services["Invoices"]["Pay"]["Args"];
    baseCurrency: string;
  }) {
    if (paymentCurrency === baseCurrency && paymentExchangeRate !== 1) {
      throw new InvoicePayExchangeRateMismatchError(
        `Payment currency (${paymentCurrency}) matches the organization's base currency (${baseCurrency}) but exchangeRate is ${paymentExchangeRate}, expected 1`,
      );
    }
  }
}
