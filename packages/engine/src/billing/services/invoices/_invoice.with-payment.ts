import {
  type InvoiceData,
  InvoiceService,
  type InvoiceServiceArgs,
  type InvoiceSystemAccounts,
  type InvoiceVatAccounts,
  type JournalInsertEntryWithOrgId,
  type JournalInsertWithOrgId,
  type VatSystemAccounts,
} from "./_invoice";
import { toBaseAmount } from "../../../_utils/currency";
import {
  assertNonNullish,
  divideAndRoundToNearest,
  isNullish,
  nonNullish,
  type Nullable,
  type Option,
} from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import type { Tx } from "@usenullish/nullish-db";
import {
  InvoiceStatus,
  isPaymentAccount,
  InvoiceJournalEntryType,
  SystemAccountPurpose,
  EXCHANGE_RATE_ONE,
} from "@usenullish/nullish-schema/db";
import type { Composites } from "@usenullish/nullish-schema/composites";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";
import { insertInvoiceJournalEntry } from "../../_helpers/invoice-journal";
import { allocate } from "../../_helpers/invoice-amounts";
import { getAccountingSetting } from "../../../core/_helpers/accounting-settings";
import { getBankRelation } from "../../../core/_helpers/bank-relations";
import { getCurrency } from "@usenullish/nullish-queries";
import { EngineError } from "../../../errors";

type Invoice = Records["Billing"]["Invoices"]["Select"];

type JournalEntrySelect = Records["Ledger"]["JournalEntries"]["Select"];
type PostingSelect = Records["Ledger"]["Postings"]["Select"];
type PostingsSelect = PostingSelect[];

type JournalInsertPostings = Composites["Journal"]["Insert"]["postings"];
type JournalInsertPosting = JournalInsertPostings[number];

type SystemAccount = Records["Ledger"]["SystemAccounts"]["Select"];
type Account = Records["Ledger"]["Accounts"]["Select"];
type BankRelation = Records["Core"]["BankRelations"]["Select"];
type SystemAccountsByPurpose = Record<SystemAccountPurpose, Option<SystemAccount>>;

type AccountingSettings = Records["Core"]["AccountingSettings"]["Select"];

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

interface PreparePaymentPostingsArgs {
  settlement?: PaymentSettlement;
  invoice: Invoice;
  payment: Services["Invoices"]["Pay"]["Args"];
  payData: PayData;
}

interface PayData extends InvoiceData {
  accounts: Omit<PaySystemAccounts, "bank"> & {
    bank: { accountId: Account["id"] };
  };
  accounting: { baseCurrency: string; decimalsShift: number };
}

export interface PaymentContext {
  invoice: Invoice;
  bankRelation: Option<BankRelation>;
  baseCurrency: Records["Core"]["Currencies"]["Select"];
  payData: PayData;
  vatAccounts: InvoiceVatAccounts;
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
    const [bankRelation, postings, systemAccounts, methods, accountingSetting, currency] =
      await Promise.all([
        isNullish(bankRelationId)
          ? undefined
          : getBankRelation({ tx, id: bankRelationId, lock: "share" }),
        this._loadPostings({ tx, invoiceId: invoice.id }),
        this._loadSystemAccounts({ tx, organizationId }),
        this._loadVatMethods({ tx, invoice }),
        getAccountingSetting({ tx, organizationId }),
        getCurrency({ tx, code: invoice.currency }),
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

    const baseCurrency =
      accountingSetting.baseCurrency === currency.code
        ? currency
        : await getCurrency({ tx, code: accountingSetting.baseCurrency });

    const invoiceAccounts = this.#assertAndMapSystemAccounts({ systemAccounts, organizationId });
    const vatAccounts = this._assertAndMapVatSystemAccounts({
      systemAccounts,
      organizationId,
      methods,
      invoice,
      postings,
    });

    const payData = this.#assertAndMapPayData({
      payAccounts: invoiceAccounts,
      bankRelation,
      vatAccounts,
      invoice,
      postings,
      accountingSetting,
      decimalsShift: baseCurrency.decimals - currency.decimals,
    });

    return { invoice, bankRelation, baseCurrency, payData, vatAccounts };
  }

  protected async _pay({
    tx,
    context: { invoice, payData, vatAccounts, baseCurrency },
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

    const journal = this.#prepareJournal({
      invoice,
      payment,
      settlement,
      vatAccounts,
      payData,
    });

    const {
      entry: { id: createdJournalId },
    } = await this._createJournal({ journal, tx });

    await this.#recordPayment({
      tx,
      organizationId: invoice.organizationId,
      journalEntryId: createdJournalId,
      invoiceId: invoice.id,
    });

    const fullyPaid = payData.alreadyReceivedPaymentsTotal + payment.amount >= payData.invoiceTotal;
    if (!fullyPaid) {
      return { invoice, journalEntryId: createdJournalId };
    }

    const paidInvoice = await this._updateInvoiceStatus({
      tx,
      invoiceId: invoice.id,
      status: InvoiceStatus.PAID,
    });

    return { invoice: paidInvoice, journalEntryId: createdJournalId };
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
  }: { invoice: Invoice } & Pick<PreparePaymentPostingsArgs, "payment">) {
    if (paymentCurrency !== invoiceCurrency) {
      throw new InvoicePayCurrencyMismatchError(
        `Payment currency (${paymentCurrency}) must match invoice currency (${invoiceCurrency})`,
      );
    }
  }

  #assertExchangeRate({
    payment: { currency: paymentCurrency, exchangeRate: paymentExchangeRate },
    baseCurrency,
  }: Pick<PreparePaymentPostingsArgs, "payment"> & { baseCurrency: string }) {
    if (paymentCurrency === baseCurrency && paymentExchangeRate !== 1) {
      throw new InvoicePayExchangeRateMismatchError(
        `Payment currency (${paymentCurrency}) matches the organization's base currency (${baseCurrency}) but exchangeRate is ${paymentExchangeRate}, expected 1`,
      );
    }
  }

  #assertAndMapPayData({
    payAccounts: { bank, ...payAccounts },
    bankRelation,
    invoice,
    postings,
    vatAccounts,
    accountingSetting,
    decimalsShift,
  }: {
    payAccounts: PaySystemAccounts;
    bankRelation: Option<BankRelation>;
    invoice: Invoice;
    postings: { invoice: PostingsSelect; payments: PostingsSelect };
    vatAccounts: InvoiceVatAccounts;
    accountingSetting: AccountingSettings;
    decimalsShift: PayData["accounting"]["decimalsShift"];
  }): PayData {
    return {
      ...this._assertAndMapInvoiceData({
        invoice,
        invoiceAccounts: payAccounts,
        postings,
        vatAccounts,
      }),
      accounts: {
        ...payAccounts,
        bank: { accountId: bankRelation?.accountId ?? bank.accountId },
      },
      accounting: { baseCurrency: accountingSetting.baseCurrency, decimalsShift },
    };
  }

  #prepareJournal({
    payment,
    invoice,
    ...rest
  }: PreparePaymentPostingsArgs & {
    vatAccounts: InvoiceVatAccounts;
  }): JournalInsertWithOrgId {
    const { organizationId } = invoice;
    const { validOn } = payment;

    const journalEntry: JournalInsertEntryWithOrgId = {
      organizationId,
      validOn: validOn ?? new Date(),
      reference: null,
    };

    return {
      entry: journalEntry,
      postings: this.#prepareJournalPostings({
        payment,
        invoice,
        ...rest,
      }),
    };
  }

  #prepareJournalPostings({
    vatAccounts,
    payData: { vat, ...payDataRest },
    ...rest
  }: PreparePaymentPostingsArgs & {
    vatAccounts: InvoiceVatAccounts;
  }): JournalInsertPostings {
    switch (vatAccounts.type) {
      case "no-vat":
      case "vat-agreed":
        return this.#prepareJournalPostingsWithoutVat({
          payData: { vat, ...payDataRest },
          ...rest,
        });
      case "vat-received":
        assertNonNullish(vat);

        return this.#prepareJournalPostingsWithVat({
          vatAccounts: vatAccounts.accounts,
          payData: { vat, ...payDataRest },
          ...rest,
        });
    }
  }

  #prepareJournalPostingsWithoutVat(args: PreparePaymentPostingsArgs): JournalInsertPostings {
    // Without VAT or with the VAT setting set to VatRemunerationMethod.AGREED - i.e. already booked and due - the
    // behavior is the same. The amount goes on the banking account with the credit on the receivable. Potential overpayment
    // goes on a creditor account.
    return this.#preparePaymentPostings(args);
  }

  #prepareJournalPostingsWithVat({
    payment,
    invoice,
    payData,
    vatAccounts,
    ...rest
  }: Omit<PreparePaymentPostingsArgs, "payData"> & {
    payData: Omit<PayData, "vat"> & {
      vat: NonNullable<PayData["vat"]>;
    };
    vatAccounts: VatSystemAccounts;
  }): JournalInsertPostings {
    // Under Swiss cash-basis VAT (prestations reçues), VAT becomes due strictly proportional
    // to cumulative payments received: (Cumulative Received * Total Invoice VAT) / Total Invoice TTC.
    // Each share (VAT rate) of the invoice follows the rule with the part of the payment settling it.
    //
    // Example: Invoice 108 CHF TTC (100 HT + 8 VAT)
    // - Payment of 5 CHF   => (5 * 8) / 108 = 0.37 CHF VAT due
    // - Payment of 50 CHF  => (50 * 8) / 108 = 3.70 CHF VAT due
    // - Overpayment 120 CHF => Capped at 8.00 CHF VAT maximum
    const vatPostings = this.#sharePayments({ payData, payment }).flatMap(
      ({
        share: {
          vatRateId,
          total,
          alreadyReceivedPaymentsTotal,
          vat: { due: vatDue, alreadyReceivedAmount: alreadyReceivedVatDueAmount },
        },
        amount,
      }) => {
        if (total === 0n) {
          return [];
        }

        const vatDueCumulative = divideAndRoundToNearest({
          value: (alreadyReceivedPaymentsTotal + amount) * vatDue,
          divisor: total,
        });

        const cappedVatDueCumulative = vatDueCumulative > vatDue ? vatDue : vatDueCumulative;

        const remainingVatDue =
          cappedVatDueCumulative > alreadyReceivedVatDueAmount
            ? cappedVatDueCumulative - alreadyReceivedVatDueAmount
            : 0n;

        return remainingVatDue > 0n
          ? this.#prepareVatPostings({
              vatAmountDue: remainingVatDue,
              vatAccounts,
              vatRateId,
              payment,
            })
          : [];
      },
    );

    return [
      ...this.#preparePaymentPostings({
        ...rest,
        invoice,
        payData,
        payment,
      }),
      ...vatPostings,
    ];
  }

  /**
   * Spreads what a payment settles of the receivable over the shares of the invoice, along what remains
   * to pay of each. A payment beyond the invoice is not spread: it is booked as an overpayment.
   */
  #sharePayments({ payData, payment }: Pick<PreparePaymentPostingsArgs, "payment" | "payData">): {
    share: PayData["shares"][number];
    amount: bigint;
  }[] {
    const excess = this.#prepareOverpaymentPosting({ payment, payData })?.credit ?? 0n;

    const amounts = allocate({
      amount: payment.amount - excess,
      weights: payData.shares.map(({ total, alreadyReceivedPaymentsTotal }) =>
        total > alreadyReceivedPaymentsTotal ? total - alreadyReceivedPaymentsTotal : 0n,
      ),
    });

    return payData.shares.map((share, index) => ({ share, amount: amounts[index] ?? 0n }));
  }

  #prepareVatPostings({
    vatAccounts: {
      taxDue: { accountId: vatTaxDueAccountId },
      remunerationReceived: { accountId: vatRemunerationReceivedAccountId },
    },
    vatRateId,
    payment: { exchangeRate: paymentExchangeRate, currency: paymentCurrency },
    vatAmountDue,
  }: Pick<PreparePaymentPostingsArgs, "payment"> & {
    vatAccounts: VatSystemAccounts;
    vatRateId: Invoice["vatRateId"];
    vatAmountDue: bigint;
  }): JournalInsertPostings {
    const vatRemunerationReceivedPosting: JournalInsertPosting = {
      accountId: vatRemunerationReceivedAccountId,
      description: null,
      debit: vatAmountDue,
      credit: 0n,
      vatRateId,
      currency: paymentCurrency,
      exchangeRate: paymentExchangeRate,
    };

    const vatTaxDuePosting: JournalInsertPosting = {
      accountId: vatTaxDueAccountId,
      description: null,
      debit: 0n,
      credit: vatAmountDue,
      vatRateId,
      currency: paymentCurrency,
      exchangeRate: paymentExchangeRate,
    };

    return [vatRemunerationReceivedPosting, vatTaxDuePosting];
  }

  #preparePaymentPostings({
    invoice,
    payment,
    settlement,
    payData,
  }: PreparePaymentPostingsArgs): JournalInsertPostings {
    const { currency: invoiceCurrency, exchangeRate: invoiceExchangeRate } = invoice;

    const {
      amount: paymentAmount,
      currency: paymentCurrency,
      exchangeRate: paymentExchangeRate,
    } = payment;

    const {
      accounts: {
        receivable: { accountId: accountsReceivableId },
        bank: { accountId: bankLedgerAccountId },
      },
    } = payData;

    const excessAmountPosting = this.#prepareOverpaymentPosting({
      payment,
      payData,
    });

    // If the client paid more than the total of the invoice, the receivable is limited and the overpaid
    // is applied to another account (the excessAmountPosting).
    const accountsReceivableAmount = paymentAmount - (excessAmountPosting?.credit ?? 0n);

    const bankPosting: JournalInsertPosting = {
      accountId: bankLedgerAccountId,
      description: null,
      debit: settlement?.amount ?? paymentAmount,
      credit: 0n,
      vatRateId: null,
      currency: settlement?.currency ?? paymentCurrency,
      exchangeRate: settlement?.exchangeRate ?? paymentExchangeRate,
    };

    const accountsReceivablePosting: JournalInsertPosting = {
      accountId: accountsReceivableId,
      description: null,
      debit: 0n,
      credit: accountsReceivableAmount,
      vatRateId: null,
      currency: invoiceCurrency,
      exchangeRate: invoiceExchangeRate,
    };

    const exchangeRateRelatedPostings =
      invoiceExchangeRate === EXCHANGE_RATE_ONE && paymentExchangeRate === EXCHANGE_RATE_ONE
        ? null
        : this.#prepareExchangeRatePostings({
            invoice,
            payData,
            payment,
            accountsReceivableAmount,
            bankPosting,
            accountsReceivablePosting,
            excessAmountPosting,
          });

    // The receivable is credited share by share, each posting carrying the VAT rate of its share.
    const accountsReceivablePostings: JournalInsertPostings = this.#sharePayments({
      payData,
      payment,
    })
      .filter(({ amount }) => amount > 0n)
      .map(({ share: { vatRateId }, amount }) => ({
        ...accountsReceivablePosting,
        credit: amount,
        vatRateId: this._shareVatRateId({ invoice, vatRateId }),
      }));

    return [
      bankPosting,
      ...accountsReceivablePostings,
      ...(nonNullish(excessAmountPosting) ? [excessAmountPosting] : []),
      ...(nonNullish(exchangeRateRelatedPostings) ? exchangeRateRelatedPostings : []),
    ];
  }

  #prepareOverpaymentPosting({
    payData: {
      invoiceTotal,
      alreadyReceivedPaymentsTotal,
      accounts: {
        shortTermDebts: { accountId: shortTermDebtsAccountId },
      },
    },
    payment: {
      amount: paymentAmount,
      currency: paymentCurrency,
      exchangeRate: paymentExchangeRate,
    },
  }: Pick<PreparePaymentPostingsArgs, "payData" | "payment">): Nullable<JournalInsertPosting> {
    const remainingReceivableAmount =
      invoiceTotal > alreadyReceivedPaymentsTotal
        ? invoiceTotal - alreadyReceivedPaymentsTotal
        : 0n;

    const excessAmount =
      paymentAmount > remainingReceivableAmount ? paymentAmount - remainingReceivableAmount : 0n;

    // Unlikely smaller than zero
    if (excessAmount <= 0n) {
      return null;
    }

    const excessAmountPosting: JournalInsertPosting = {
      accountId: shortTermDebtsAccountId,
      description: null,
      debit: 0n,
      credit: excessAmount,
      vatRateId: null,
      currency: paymentCurrency,
      exchangeRate: paymentExchangeRate,
    };

    return excessAmountPosting;
  }

  #prepareExchangeRatePostings({
    payment,
    invoice,
    payData,
    accountsReceivableAmount,
    bankPosting,
    accountsReceivablePosting,
    excessAmountPosting,
  }: PreparePaymentPostingsArgs & {
    accountsReceivableAmount: bigint;
    bankPosting: JournalInsertPosting;
    accountsReceivablePosting: JournalInsertPosting;
    excessAmountPosting: Nullable<JournalInsertPosting>;
  }): JournalInsertPostings {
    const exchangeRateDifferencePosting = this.#prepareExchangeRateDifferencePosting({
      invoice,
      payData,
      payment,
      accountsReceivableAmount,
    });

    const roundingDifferencePosting = this.#prepareExchangeRateRoundingDifferencePosting({
      payData,
      bankPosting,
      accountsReceivablePosting,
      excessAmountPosting,
      exchangeRateDifferencePosting,
    });

    return [
      ...(nonNullish(exchangeRateDifferencePosting) ? [exchangeRateDifferencePosting] : []),
      ...(nonNullish(roundingDifferencePosting) ? [roundingDifferencePosting] : []),
    ];
  }

  #prepareExchangeRateDifferencePosting({
    payment: { exchangeRate: paymentExchangeRate },
    invoice,
    payData: {
      accounts: {
        exchangeRate: {
          losses: { accountId: lossesAccountId },
          gain: { accountId: gainAccountId },
        },
      },
      accounting: { baseCurrency, decimalsShift },
    },
    accountsReceivableAmount,
  }: PreparePaymentPostingsArgs & {
    accountsReceivableAmount: bigint;
  }): Nullable<JournalInsertPosting> {
    const { exchangeRate: invoiceExchangeRate } = invoice;

    const receivableAmountAtPaymentRate = toBaseAmount({
      amount: accountsReceivableAmount,
      exchangeRate: paymentExchangeRate,
      decimalsShift,
    });

    const receivableAmountAtInvoiceRate = toBaseAmount({
      amount: accountsReceivableAmount,
      exchangeRate: invoiceExchangeRate,
      decimalsShift,
    });

    const exchangeRateDifference = receivableAmountAtPaymentRate - receivableAmountAtInvoiceRate;

    if (exchangeRateDifference === 0n) {
      return null;
    }

    const exchangeRateDifferencePosting: JournalInsertPosting = {
      accountId: exchangeRateDifference >= 0n ? gainAccountId : lossesAccountId,
      description: null,
      debit: exchangeRateDifference < 0n ? -exchangeRateDifference : 0n,
      credit: exchangeRateDifference > 0n ? exchangeRateDifference : 0n,
      vatRateId: null,
      currency: baseCurrency,
      exchangeRate: EXCHANGE_RATE_ONE,
    };

    return exchangeRateDifferencePosting;
  }

  #prepareExchangeRateRoundingDifferencePosting({
    payData: {
      accounts: {
        roundingDifferences: { accountId: roundingDifferencesAccountId },
      },
      accounting: { baseCurrency, decimalsShift },
    },
    bankPosting,
    accountsReceivablePosting,
    excessAmountPosting,
    exchangeRateDifferencePosting,
  }: Pick<PreparePaymentPostingsArgs, "payData"> & {
    bankPosting: JournalInsertPosting;
    accountsReceivablePosting: JournalInsertPosting;
    excessAmountPosting: Nullable<JournalInsertPosting>;
    exchangeRateDifferencePosting: Nullable<JournalInsertPosting>;
  }): Nullable<JournalInsertPosting> {
    const bankBaseAmount = toBaseAmount({
      amount: bankPosting.debit,
      exchangeRate: bankPosting.exchangeRate,
      decimalsShift,
    });

    const accountsReceivableBaseAmount = toBaseAmount({
      amount: accountsReceivablePosting.credit,
      exchangeRate: accountsReceivablePosting.exchangeRate,
      decimalsShift,
    });

    const overpaymentBaseAmount = excessAmountPosting
      ? toBaseAmount({
          amount: excessAmountPosting.credit,
          exchangeRate: excessAmountPosting.exchangeRate,
          decimalsShift,
        })
      : 0n;

    const exchangeRateDifferenceBaseAmount =
      (exchangeRateDifferencePosting?.credit ?? 0n) - (exchangeRateDifferencePosting?.debit ?? 0n);

    // The sum of all base-currency debits must equal the sum of all base-currency credits.
    // Therefore, we are checking if there is any rounding differences due to the usage of a
    // foreign exchange rate.
    const roundingDifference =
      bankBaseAmount -
      (accountsReceivableBaseAmount + overpaymentBaseAmount + exchangeRateDifferenceBaseAmount);

    if (roundingDifference === 0n) {
      return null;
    }

    return {
      accountId: roundingDifferencesAccountId,
      description: null,
      debit: roundingDifference < 0n ? -roundingDifference : 0n,
      credit: roundingDifference > 0n ? roundingDifference : 0n,
      vatRateId: null,
      currency: baseCurrency,
      exchangeRate: EXCHANGE_RATE_ONE,
    };
  }

  async #recordPayment(args: {
    organizationId: Invoice["organizationId"];
    journalEntryId: JournalEntrySelect["id"];
    invoiceId: Invoice["id"];
    tx: Tx;
  }): Promise<void> {
    await insertInvoiceJournalEntry({
      ...args,
      entryType: InvoiceJournalEntryType.PAYMENT,
    });
  }
}
