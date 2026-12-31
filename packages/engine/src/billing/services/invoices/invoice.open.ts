import { type Tx } from "@usenullish/nullish-db";
import {
  assertNonNullish,
  isNullish,
  nonNullish,
  type Option,
  divideAndRoundToNearest,
  type Result,
  tryCatch,
} from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import {
  SystemAccountPurpose,
  VatRemunerationMethod,
  RATE_SCALE_IN_PERCENT,
  InvoiceJournalEntryType,
  InvoiceStatus,
  VatPaymentMethod,
  INVOICE_CHARGE_LINE_TYPES,
  INVOICE_LINE_VAT_TYPES,
  INVOICE_RESERVED_ACCOUNT_PURPOSES,
  INVOICE_VAT_TYPES,
} from "@usenullish/nullish-schema/db";
import { type Composites } from "@usenullish/nullish-schema/composites";
import {
  InvoiceService,
  type InvoiceServiceArgs,
  type JournalInsertEntryWithOrgId,
  type JournalInsertWithOrgId,
} from "./_invoice";
import {
  balanceInvoicePostings,
  clearPosting,
  exchangeGain,
  loadInvoiceValuation,
  type InvoiceValuation,
} from "../../_helpers/invoice-currency";
import { listAllLines } from "../../_helpers/lines";
import { fundSetOffs, type FundedBreakdown } from "../../_helpers/invoice-credits";
import { loadInvoiceVat, type VatData } from "../../../core/_helpers/vat";
import { parseRate } from "../../../_utils/vat";
import { insertInvoiceJournalEntry } from "../../_helpers/invoice-journal";
import {
  allocate,
  computeInvoiceBreakdown,
  type InvoiceBreakdown,
  type InvoiceShare,
} from "../../_helpers/invoice-amounts";
import { EngineError } from "../../../errors";

type Invoice = Records["Billing"]["Invoices"]["Select"];

type Line = Records["Billing"]["Lines"]["Select"];
type Lines = Line[];

type JournalInsertPostings = Composites["Journal"]["Insert"]["postings"];
type JournalInsertPosting = JournalInsertPostings[number];

type SystemAccount = Records["Ledger"]["SystemAccounts"]["Select"];
type SystemAccountId = Pick<SystemAccount, "accountId">;
type SystemAccountsByPurpose = Record<SystemAccountPurpose, Option<SystemAccount>>;

type VatRate = VatData["rate"];

// The VAT methods of the organization on the issue date and the rates the lines are charged at. Without
// methods the invoice is opened without VAT.
interface InvoiceVat {
  methods: Option<VatData["methods"]>;
  rates: Map<VatRate["id"], VatRate>;
}

interface OpenAccounts {
  incomeAccount: SystemAccountId;
  roundingAccount: SystemAccountId;
  accountsReceivable: SystemAccountId;
  exchangeRateLosses: Option<SystemAccount>;
  exchangeRateGains: Option<SystemAccount>;
  vatTaxDue: Option<SystemAccount>;
  vatRemunerationReceived: Option<SystemAccount>;
}

type JournalEntrySelect = Records["Ledger"]["JournalEntries"]["Select"];

class InvoiceOpenNegativeTotalError extends EngineError {}
class InvoiceUnexpectedRoundingError extends EngineError {}
class InvoiceUndefinedVatSystemAccountError extends EngineError {}
class InvoiceUnsupportedVatRateError extends EngineError {}
class InvoiceSetOffExceedsTotalError extends EngineError {}

export class OpenInvoiceService extends InvoiceService {
  private constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  static create(args: InvoiceServiceArgs): OpenInvoiceService {
    return new this(args);
  }

  open(): Promise<Result<Invoice>> {
    return this._withViewRefresh(async () => {
      return await this.#open();
    });
  }

  #open(): Promise<Result<Invoice>> {
    return tryCatch(async () => {
      return await this._withAuthAndStream(async (tx) => {
        const invoice = await this._loadInvoice({ tx });

        this._assertInvoiceStatus({ invoice, status: InvoiceStatus.DRAFT });

        const lines = await this.#loadLines({ tx, invoiceId: invoice.id });

        const systemAccounts = await this._loadSystemAccounts({
          tx,
          organizationId: invoice.organizationId,
        });

        const vat = await this.#loadVat({ tx, invoice, lines });

        const {
          accountsReceivable,
          incomeAccount: systemIncomeAccount,
          ...accounts
        } = this.#assertAndMapSystemAccounts({
          systemAccounts,
          organizationId: invoice.organizationId,
        });

        const { incomeAccount } = this.#assertAndMapIncomeAccount({
          incomeAccountId: invoice.incomeAccountId,
          organizationId: invoice.organizationId,
          systemIncomeAccount,
        });

        const reserved = new Set(
          INVOICE_RESERVED_ACCOUNT_PURPOSES.map((purpose) => systemAccounts[purpose]?.accountId),
        );
        if (lines.some(({ accountId }) => accountId && reserved.has(accountId))) {
          throw new EngineError(
            "Choose an account other than the debtor, VAT, rounding or exchange control accounts.",
          );
        }
        const breakdown = await fundSetOffs({
          tx,
          invoice,
          breakdown: this.#computeBreakdown({ invoice, lines, vat }),
        });

        const journal = await this.#prepareJournal({
          tx,
          invoice,
          breakdown,
          vat,
          accounts: { ...accounts, incomeAccount, accountsReceivable },
        });

        const {
          entry: { id: createdJournalId },
        } = await this._createJournal({ journal, tx });

        await this.#recordOpen({
          tx,
          organizationId: invoice.organizationId,
          journalEntryId: createdJournalId,
          invoiceId: invoice.id,
        });

        const opened = await this._updateInvoiceStatus({
          tx,
          invoiceId: invoice.id,
          status: InvoiceStatus.OPEN,
        });

        return breakdown.totals.payable === 0n
          ? await this._updateInvoiceStatus({
              tx,
              invoiceId: invoice.id,
              status: InvoiceStatus.PAID,
            })
          : opened;
      });
    });
  }

  async #loadLines(args: { tx: Tx; invoiceId: Invoice["id"] }): Promise<Lines> {
    const lines = await listAllLines(args);

    // The lines the client is charged, a set-off alone settles nothing.
    if (!lines.some(({ type }) => INVOICE_CHARGE_LINE_TYPES.includes(type))) {
      throw new EngineError("An invoice needs at least one charge before it can be issued.");
    }

    return lines;
  }

  async #loadVat({
    tx,
    invoice: { organizationId, issueOn: validOn, vatRateId: invoiceVatRateId },
    lines,
  }: {
    tx: Tx;
    invoice: Invoice;
    lines: Lines;
  }): Promise<InvoiceVat> {
    const vatRateIds = [
      ...new Set(
        [invoiceVatRateId, ...lines.map(({ vatRateId }) => vatRateId)].filter((vatRateId) =>
          nonNullish(vatRateId),
        ),
      ),
    ];

    return loadInvoiceVat({ tx, organizationId, validOn, ids: vatRateIds });
  }

  #computeBreakdown({
    invoice,
    lines,
    vat: { rates },
  }: {
    invoice: Invoice;
    lines: Lines;
    vat: InvoiceVat;
  }): InvoiceBreakdown {
    const breakdown = computeInvoiceBreakdown({ invoice, lines, rates });

    for (const { subtotal, roundingDifference } of breakdown.shares) {
      if (subtotal < 0n) {
        throw new InvoiceOpenNegativeTotalError(
          `Invoice total is negative (${subtotal}): the discounts exceed the items they are deducted from.`,
        );
      }

      if (roundingDifference < 0n) {
        throw new InvoiceUnexpectedRoundingError(
          `Unexpected negative rounding difference for invoice: the sum of the lines exceed its total (${subtotal}).`,
        );
      }
    }

    const { total, setOff } = breakdown.totals;

    if (setOff > total) {
      throw new InvoiceSetOffExceedsTotalError(
        `The set-offs (${setOff}) exceed the total of the invoice (${total}).`,
      );
    }

    return breakdown;
  }

  async #prepareJournal({
    tx,
    invoice,
    ...rest
  }: {
    tx: Tx;
    invoice: Invoice;
    breakdown: FundedBreakdown;
    vat: InvoiceVat;
    accounts: OpenAccounts;
  }): Promise<JournalInsertWithOrgId> {
    const { organizationId, issueOn } = invoice;

    const journalEntry: JournalInsertEntryWithOrgId = {
      organizationId,
      validOn: issueOn,
      reference: null,
    };

    return {
      entry: journalEntry,
      postings: this.#prepareJournalPostings({
        invoice,
        valuation: await loadInvoiceValuation({ tx, invoice }),
        ...rest,
      }),
    };
  }

  /**
   * One entry books the whole invoice:
   * - per share (VAT rate): the turnover on the accounts of its lines, the VAT owed, and the receivable,
   *   VAT included. The receivable and the VAT carry the rate of their share, so that the payments and
   *   the VAT declaration can tell the shares apart.
   * - the set-offs: what the client is owed settles the receivable, without any payment.
   */
  #prepareJournalPostings({
    invoice,
    breakdown: { shares, setOffs },
    vat,
    accounts,
    valuation,
  }: {
    valuation: InvoiceValuation;
    invoice: Invoice;
    breakdown: FundedBreakdown;
    vat: InvoiceVat;
    accounts: OpenAccounts;
  }): JournalInsertPostings {
    const {
      accountsReceivable: { accountId: accountsReceivableId },
    } = accounts;

    const common: Pick<
      JournalInsertPosting,
      "currency" | "exchangeRate" | "vatRateId" | "description"
    > = {
      currency: invoice.currency,
      exchangeRate: invoice.exchangeRate,
      vatRateId: null,
      description: null,
    };

    const positive = (postings: JournalInsertPostings): JournalInsertPostings =>
      postings.filter(({ debit, credit }) => debit > 0n || credit > 0n);

    const postings = positive([
      ...shares.flatMap((share) =>
        this.#prepareSharePostings({ share, vat, accounts, common, invoice }),
      ),
      ...shares.map(({ vatRateId, total }) => ({
        ...common,
        accountId: accountsReceivableId,
        debit: total,
        credit: 0n,
        vatRateId: this._shareVatRateId({ invoice, vatRateId }),
      })),
      ...shares.map(({ vatRateId, setOff }) => ({
        ...common,
        accountId: accountsReceivableId,
        debit: 0n,
        credit: setOff,
        vatRateId: this._shareVatRateId({ invoice, vatRateId }),
      })),
      ...setOffs.flatMap(({ accountId, description, amount, settled, exchangeRate }) => {
        assertNonNullish(accountId, "A set-off line has no account");
        return clearPosting({
          posting: { ...common, accountId, description, exchangeRate, debit: amount, credit: 0n },
          settled,
          valuation,
        });
      }),
    ]);

    return balanceInvoicePostings({
      postings,
      valuation,
      rounding: accounts.roundingAccount,
      gains: accounts.exchangeRateGains,
      losses: accounts.exchangeRateLosses,
      gain: setOffs.reduce(
        (sum, { amount, exchangeRate }) =>
          sum + exchangeGain({ amount, exchangeRate, invoice, valuation }),
        0n,
      ),
    });
  }

  #prepareSharePostings({
    share: {
      vatRateId,
      accounts: shareAccounts,
      roundingDifference,
      vat: clientVat,
      total,
      setOff,
    },
    vat: { methods, rates },
    accounts: {
      incomeAccount: { accountId: incomeAccountId },
      roundingAccount: { accountId: roundingAccountId },
      vatTaxDue,
      vatRemunerationReceived,
    },
    common,
    invoice,
  }: {
    share: InvoiceShare;
    vat: InvoiceVat;
    accounts: OpenAccounts;
    common: Pick<JournalInsertPosting, "currency" | "exchangeRate" | "vatRateId" | "description">;
    invoice: Invoice;
  }): JournalInsertPostings {
    const rate = isNullish(vatRateId) ? undefined : rates.get(vatRateId);

    if (nonNullish(rate) && nonNullish(methods)) {
      this.#assertVatRate({ rate, methods, invoice });
    }

    // The VAT owed to the tax administration: what the client is charged with the effective method, the
    // net rate applied to the total, VAT included, with the net rate method.
    const vatDue =
      isNullish(rate) || isNullish(methods) || rate.rate === 0
        ? 0n
        : this.#computeVatDue({
            paymentMethod: methods.paymentMethod,
            netRate: rate.netRate,
            clientVat,
            invoiceTotalPlusVat: total,
          });

    // With the net rate method the client is charged more VAT than what is owed: the difference is
    // turnover, spread over the accounts of the lines.
    const turnovers = allocate({
      amount: clientVat - vatDue,
      weights: shareAccounts.map(({ amount }) => amount),
    }).map((extra, index) => (shareAccounts[index]?.amount ?? 0n) + extra);

    // We attach vatRateId to the revenue posting lines because they define the taxable turnover.
    const revenuePostings: JournalInsertPostings = shareAccounts.map(({ accountId }, index) => {
      const turnover = turnovers[index] ?? 0n;

      return {
        ...common,
        accountId: accountId ?? incomeAccountId,
        debit: turnover < 0n ? -turnover : 0n,
        credit: turnover > 0n ? turnover : 0n,
        vatRateId,
      };
    });

    const roundingDifferencePosting: JournalInsertPosting = {
      ...common,
      accountId: roundingAccountId,
      debit: 0n,
      credit: roundingDifference,
    };

    // On received basis (prestations reçues) the VAT is only owed once the client settles: it waits on the
    // unrealized VAT account, except the part the set-offs settle right away.
    const [vatSettled = 0n] =
      methods?.remunerationMethod === VatRemunerationMethod.RECEIVED
        ? allocate({ amount: vatDue, weights: [setOff, total - setOff] })
        : [vatDue];

    const vatPostings: JournalInsertPostings = [
      { account: vatRemunerationReceived, credit: vatDue - vatSettled },
      { account: vatTaxDue, credit: vatSettled },
    ]
      .filter(({ credit }) => credit > 0n)
      .map(({ account, credit }) => {
        if (isNullish(account)) {
          throw new InvoiceUndefinedVatSystemAccountError(
            `Organization ${invoice.organizationId} has no VAT system account`,
          );
        }

        return {
          ...common,
          accountId: account.accountId,
          debit: 0n,
          credit,
          vatRateId: this._shareVatRateId({ invoice, vatRateId }),
        };
      });

    return [...revenuePostings, roundingDifferencePosting, ...vatPostings];
  }

  // The rate of the invoice is a turnover. A line can also name a non-consideration of its own.
  #assertVatRate({
    rate: { id, type },
    methods: { paymentMethod },
    invoice: { vatRateId: invoiceVatRateId },
  }: {
    rate: VatRate;
    methods: VatData["methods"];
    invoice: Invoice;
  }) {
    const types = id === invoiceVatRateId ? INVOICE_VAT_TYPES : INVOICE_LINE_VAT_TYPES;

    if (!types[paymentMethod].includes(type)) {
      throw new InvoiceUnsupportedVatRateError(
        `VAT rates type ${type} is not supported for the ${paymentMethod} payment method`,
      );
    }
  }

  #computeVatDue({
    paymentMethod,
    netRate,
    clientVat,
    invoiceTotalPlusVat,
  }: {
    paymentMethod: VatData["methods"]["paymentMethod"];
    netRate: VatData["rate"]["netRate"];
    clientVat: bigint;
    invoiceTotalPlusVat: bigint;
  }): bigint {
    if (paymentMethod === VatPaymentMethod.EFFECTIVE) {
      return clientVat;
    }

    assertNonNullish(netRate, "The net rate tax of the invoice has no net rate");

    const netVatRate = parseRate(netRate);

    // Compensation TVA due selon méthode de décompte est calculé sur le montant facturé d'après observation
    // e.g.
    // Facture hors TVA 205 CHF
    // TVA 8.1% 16.605 CHF = TVA facturée
    // Total 221.605 CHF = Facture aux clients
    // TVA due 221.605 * 6.2% = 13.73951 CHF
    return divideAndRoundToNearest({
      value: invoiceTotalPlusVat * netVatRate,
      divisor: RATE_SCALE_IN_PERCENT,
    });
  }

  #assertAndMapIncomeAccount({
    organizationId,
    incomeAccountId,
    systemIncomeAccount,
  }: {
    systemIncomeAccount: Option<SystemAccount>;
  } & Pick<Invoice, "incomeAccountId" | "organizationId">): {
    incomeAccount: SystemAccountId;
  } {
    const incomeAccount = nonNullish(incomeAccountId)
      ? { accountId: incomeAccountId }
      : systemIncomeAccount;

    assertNonNullish(
      incomeAccount,
      `Organization ${organizationId} has no specific income account nor default_income system account`,
    );

    return { incomeAccount };
  }

  #assertAndMapSystemAccounts({
    systemAccounts: {
      debtor: accountsReceivable,
      default_income: incomeAccount,
      exchange_rate_losses: exchangeRateLosses,
      exchange_rate_gains: exchangeRateGains,
      rounding_differences: roundingAccount,
      vat_remuneration_received: vatRemunerationReceived,
      vat_tax_due: vatTaxDue,
    },
    organizationId,
  }: {
    systemAccounts: SystemAccountsByPurpose;
  } & Pick<Invoice, "organizationId">): {
    accountsReceivable: SystemAccount;
    incomeAccount: Option<SystemAccount>;
    roundingAccount: SystemAccount;
  } & Pick<
    OpenAccounts,
    "vatTaxDue" | "vatRemunerationReceived" | "exchangeRateLosses" | "exchangeRateGains"
  > {
    assertNonNullish(
      accountsReceivable,
      `Organization ${organizationId} has no debtor system account`,
    );

    assertNonNullish(
      roundingAccount,
      `Organization ${organizationId} has no rounding_differences system account`,
    );

    return {
      accountsReceivable,
      incomeAccount,
      roundingAccount,
      exchangeRateLosses,
      exchangeRateGains,
      vatTaxDue,
      vatRemunerationReceived,
    };
  }

  async #recordOpen(args: {
    organizationId: Invoice["organizationId"];
    journalEntryId: JournalEntrySelect["id"];
    invoiceId: Invoice["id"];
    tx: Tx;
  }): Promise<void> {
    await insertInvoiceJournalEntry({
      ...args,
      entryType: InvoiceJournalEntryType.OPEN,
    });
  }
}
