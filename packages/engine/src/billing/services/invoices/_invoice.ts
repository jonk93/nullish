import { insertJournal } from "@usenullish/nullish-queries";
import { type DbUserStreamContextArgs, type Tx } from "@usenullish/nullish-db";
import { type Records } from "@usenullish/nullish-schema/records";
import {
  InvoiceJournalEntryType,
  SystemAccountPurpose,
  VatRemunerationMethod,
} from "@usenullish/nullish-schema/db";
import {
  assertArrayAtLeastOne,
  divideAndRoundToNearest,
  isNullish,
  nonNullish,
  type Nullable,
  type Nullish,
  type Option,
} from "@usenullish/nullish-common";
import { getJournalEntry, listPostings } from "../../../ledger/_helpers/journal";
import { type Composites } from "@usenullish/nullish-schema/composites";
import { allocate } from "../../_helpers/invoice-amounts";
import { clearPosting, exchangeGain, type InvoiceValuation } from "../../_helpers/invoice-currency";
import { getInvoice, updateInvoice } from "../../_helpers/invoices";
import { getSystemAccounts } from "../../../ledger/_helpers/accounts-system";
import { getVatMethods, type VatData } from "../../../core/_helpers/vat";
import {
  getInvoiceJournalEntryForInvoice,
  listInvoiceJournalEntries,
} from "../../_helpers/invoice-journal";
import { EngineError } from "../../../errors";
import { ServiceContext } from "../../../_service/service";
import type { LockStrength } from "drizzle-orm/pg-core";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type InvoiceId = Records["Billing"]["Invoices"]["Select"]["id"];

type PostingSelect = Records["Ledger"]["Postings"]["Select"];
type PostingsSelect = PostingSelect[];

type JournalEntrySelect = Records["Ledger"]["JournalEntries"]["Select"];

type SelectJournal = Composites["Journal"]["Select"];
type JournalInsert = Composites["Journal"]["Insert"];

export type JournalInsertEntryWithOrgId = JournalInsert["entry"] & {
  organizationId: Invoice["organizationId"];
};
export type JournalInsertWithOrgId = {
  entry: JournalInsertEntryWithOrgId;
  postings: JournalInsert["postings"];
};

type PaymentSelect = Records["Billing"]["InvoiceJournal"]["Select"];
type PaymentsSelect = PaymentSelect[];

type SystemAccount = Records["Ledger"]["SystemAccounts"]["Select"];
type SystemAccountsByPurpose = Record<SystemAccountPurpose, Option<SystemAccount>>;

type VatMethods = VatData["methods"];

export type InvoiceServiceArgs = DbUserStreamContextArgs & { invoiceId: InvoiceId };

export interface VatSystemAccounts {
  remunerationReceived: SystemAccount;
  taxDue: SystemAccount;
}

export type InvoiceVatAccounts =
  | { type: "no-vat" }
  | { type: "vat-agreed" }
  | { type: "vat-received"; accounts: VatSystemAccounts };

export interface InvoiceSystemAccounts {
  receivable: SystemAccount;
}

export interface InvoiceDataVat {
  due: bigint;
  alreadyReceivedAmount: bigint;
}

// A share of the invoice as it is booked: the receivable of one VAT rate, what the client still had to pay
// of it once the invoice was opened, what was received since, and its VAT waiting to be realized.
export interface InvoiceDataShare {
  vatRateId: Invoice["vatRateId"];
  total: bigint;
  setOff: bigint;
  alreadyReceivedPaymentsTotal: bigint;
  vat: InvoiceDataVat;
}

export interface InvoiceData {
  invoiceTotal: bigint;
  alreadyReceivedPaymentsTotal: bigint;
  shares: InvoiceDataShare[];
  vat: Nullish<{ accounts: VatSystemAccounts }>;
}

class InvoiceInvalidStatusError extends EngineError {}
class InvoiceUndefinedVatMethodsError extends EngineError {}
class InvoiceUndefinedVatRemunerationSystemAccountError extends EngineError {}
class InvoiceUndefinedVatTaxDueSystemAccountError extends EngineError {}

export abstract class InvoiceService extends ServiceContext {
  readonly #invoiceId: InvoiceId;

  protected constructor({ invoiceId, ...rest }: InvoiceServiceArgs) {
    super(rest);

    this.#invoiceId = invoiceId;
  }

  /**
   * Get the invoice and lock it for the transaction to avoid any changes in the meantime as
   * we aim to update its status if we are able to create all the journal and postings.
   */
  protected async _loadInvoice({
    tx,
    lock = "no key update",
  }: {
    tx: Tx;
    lock?: Nullable<LockStrength>;
  }): Promise<Invoice> {
    return await getInvoice({
      tx,
      id: this.#invoiceId,
      lock: lock ?? undefined,
    });
  }

  protected _assertInvoiceStatus({
    invoice,
    status,
  }: {
    invoice: Invoice;
    status: Invoice["status"];
  }) {
    if (invoice.status !== status) {
      throw new InvoiceInvalidStatusError(
        `Unexpected status: Invoice ${invoice.id} is ${invoice.status} and not ${status}`,
      );
    }
  }

  protected async _loadSystemAccounts(
    args: { tx: Tx } & Pick<Invoice, "organizationId">,
  ): Promise<SystemAccountsByPurpose> {
    return getSystemAccounts({ ...args, lock: "share" });
  }

  protected async _loadVatMethods({
    tx,
    invoice: { organizationId, issueOn },
  }: {
    tx: Tx;
    invoice: Invoice;
  }): Promise<Option<VatMethods>> {
    return await getVatMethods({ tx, organizationId, validOn: issueOn });
  }

  /**
   * The VAT rate a posting on the receivable or on a VAT account carries. An invoice has one share per VAT
   * rate of its lines: the postings of a share carry its rate, except the share at the rate of the invoice,
   * whose postings stay without one. Read back, a posting without a rate follows the rate of the invoice.
   */
  protected _shareVatRateId({
    invoice: { vatRateId: invoiceVatRateId },
    vatRateId,
  }: {
    invoice: Pick<Invoice, "vatRateId">;
    vatRateId: Invoice["vatRateId"];
  }): Invoice["vatRateId"] {
    return vatRateId === invoiceVatRateId ? null : vatRateId;
  }

  protected async _createJournal({
    journal,
    tx,
  }: {
    journal: JournalInsertWithOrgId;
    tx: Tx;
  }): Promise<SelectJournal> {
    return await insertJournal({
      tx,
      values: journal,
    });
  }

  protected async _updateInvoiceStatus({
    status,
    ...rest
  }: {
    tx: Tx;
    invoiceId: InvoiceId;
    status: Invoice["status"];
  }): Promise<Invoice> {
    return await updateInvoice({
      ...rest,
      values: { status },
    });
  }

  protected async _loadPostings({
    tx,
    invoiceId,
  }: {
    tx: Tx;
    invoiceId: Invoice["id"];
  }): Promise<{ invoice: PostingsSelect; payments: PostingsSelect }> {
    // Load the journal entries linked with the invoice
    // and all the journal related to payments linked with the invoice
    // (client might pay multiple times)
    const [invoiceJournal, payments] = await Promise.all([
      this._loadInvoiceOpeningJournal({
        tx,
        invoiceId,
      }),
      this.#loadPreviousPayments({
        tx,
        invoiceId,
      }),
    ]);

    // Load all the postings of the journals
    const [invoicePostings, ...paymentsPostings] = await Promise.all([
      this._loadJournalPostings({ tx, journalId: invoiceJournal.id }),
      ...payments.map(({ journalEntryId: journalId }) =>
        this._loadJournalPostings({ tx, journalId }),
      ),
    ]);

    return {
      invoice: invoicePostings,
      payments: paymentsPostings.flat(),
    };
  }

  protected async _loadInvoiceOpeningJournal(args: {
    tx: Tx;
    invoiceId: Invoice["id"];
  }): Promise<JournalEntrySelect> {
    const { journalEntryId } = await getInvoiceJournalEntryForInvoice({
      ...args,
      entryType: InvoiceJournalEntryType.OPEN,
    });

    return await getJournalEntry({ ...args, journalId: journalEntryId });
  }

  async #loadPreviousPayments(args: { tx: Tx; invoiceId: Invoice["id"] }): Promise<PaymentsSelect> {
    return await listInvoiceJournalEntries({
      ...args,
      entryType: InvoiceJournalEntryType.PAYMENT,
    });
  }

  protected async _loadJournalPostings(args: {
    tx: Tx;
    journalId: JournalEntrySelect["id"];
  }): Promise<PostingsSelect> {
    return await listPostings(args);
  }

  protected _assertAndMapVatSystemAccounts({
    systemAccounts: {
      vat_remuneration_received: vatRemunerationReceivedAccount,
      vat_tax_due: vatTaxDueAccount,
    },
    organizationId,
    methods,
    invoice: { vatRateId: invoiceVatRateId, id: invoiceId },
    postings: { invoice: invoicePostings },
  }: {
    systemAccounts: SystemAccountsByPurpose;
    methods: Option<VatMethods>;
    invoice: Invoice;
    postings: { invoice: PostingsSelect };
  } & Pick<Invoice, "organizationId">): InvoiceVatAccounts {
    // The invoice has VAT when it has a rate or one of its lines had one, which its postings carry.
    const withVat =
      nonNullish(invoiceVatRateId) ||
      invoicePostings.some(({ vatRateId }) => nonNullish(vatRateId));

    if (!withVat) {
      return { type: "no-vat" };
    }

    if (isNullish(methods)) {
      throw new InvoiceUndefinedVatMethodsError(
        `Invoice ${invoiceId} has a vatRateId but organization ${organizationId} has no VAT methods for its issue date`,
      );
    }

    // On agreed basis (prestations convenues), VAT was already claimed/booked upon invoice issuance,
    // so no unrealized VAT account needs to be processed.
    if (methods.remunerationMethod === VatRemunerationMethod.AGREED) {
      return { type: "vat-agreed" };
    }

    if (isNullish(vatRemunerationReceivedAccount)) {
      throw new InvoiceUndefinedVatRemunerationSystemAccountError(
        `Organization ${organizationId} has no VAT remuneration system account`,
      );
    }

    if (isNullish(vatTaxDueAccount)) {
      throw new InvoiceUndefinedVatTaxDueSystemAccountError(
        `Organization ${organizationId} has no VAT tax due system account`,
      );
    }

    return {
      type: "vat-received",
      accounts: {
        remunerationReceived: vatRemunerationReceivedAccount,
        taxDue: vatTaxDueAccount,
      },
    };
  }

  /**
   * Reads the invoice back from its postings, share by share (see _shareVatRateId).
   */
  protected _assertAndMapInvoiceData({
    invoiceAccounts: {
      receivable: { accountId: accountsReceivableId },
    },
    invoice: { id: invoiceId, vatRateId: invoiceVatRateId, currency },
    postings: { invoice: invoicePostings, payments: paymentsPostings },
    vatAccounts,
  }: {
    invoiceAccounts: InvoiceSystemAccounts;
    invoice: Invoice;
    postings: { invoice: PostingsSelect; payments: PostingsSelect };
    vatAccounts: InvoiceVatAccounts;
  }): InvoiceData {
    const vat = vatAccounts.type === "vat-received" ? { accounts: vatAccounts.accounts } : null;

    const byRate = new Map<Invoice["vatRateId"], InvoiceDataShare>();
    // Base-currency rounding corrections adjust carrying values only.
    // Amounts owed and paid are always in the currency of the invoice.
    for (const posting of invoicePostings) {
      if (posting.accountId !== accountsReceivableId || posting.currency !== currency) continue;
      const vatRateId = posting.vatRateId ?? invoiceVatRateId;
      const share = byRate.get(vatRateId) ?? {
        vatRateId,
        total: 0n,
        setOff: 0n,
        alreadyReceivedPaymentsTotal: 0n,
        vat: { due: 0n, alreadyReceivedAmount: 0n },
      };
      share.total += posting.debit - posting.credit;
      share.setOff += posting.credit;
      byRate.set(vatRateId, share);
    }
    const shares = [...byRate.values()];
    assertArrayAtLeastOne(
      shares,
      `No debtor posting found on invoice ${invoiceId}'s journal entry`,
    );

    if (vat) {
      for (const posting of invoicePostings) {
        if (
          posting.accountId !== vat.accounts.remunerationReceived.accountId ||
          posting.currency !== currency
        )
          continue;
        const share = byRate.get(posting.vatRateId ?? invoiceVatRateId);
        if (share) share.vat.due += posting.credit;
      }
    }
    for (const posting of paymentsPostings) {
      const share = byRate.get(posting.vatRateId ?? invoiceVatRateId);
      if (!share || posting.currency !== currency) continue;
      if (posting.accountId === accountsReceivableId)
        share.alreadyReceivedPaymentsTotal += posting.credit;
      if (posting.accountId === vat?.accounts.taxDue.accountId)
        share.vat.alreadyReceivedAmount += posting.credit;
    }

    return {
      invoiceTotal: shares.reduce((total, share) => total + share.total, 0n),
      alreadyReceivedPaymentsTotal: shares.reduce(
        (total, share) => total + share.alreadyReceivedPaymentsTotal,
        0n,
      ),
      shares,
      vat,
    };
  }

  // A write-off clears the same outstanding shares as a final payment, but
  // reverses the unrealized VAT instead of transferring it to tax due.
  protected _prepareSettlement({
    invoice,
    data: {
      shares,
      accounts: { receivable },
      vat,
    },
    valuation,
    payment,
  }: {
    invoice: Invoice;
    data: InvoiceData & { accounts: InvoiceSystemAccounts };
    valuation: InvoiceValuation;
    payment?: { amount: bigint; exchangeRate: number };
  }) {
    const weights = shares.map(({ total, alreadyReceivedPaymentsTotal }) =>
      total > alreadyReceivedPaymentsTotal ? total - alreadyReceivedPaymentsTotal : 0n,
    );
    const outstanding = weights.reduce((sum, amount) => sum + amount, 0n);
    const paid = payment?.amount ?? outstanding;
    const cleared = paid < outstanding ? paid : outstanding;
    const amounts = allocate({ amount: cleared, weights });

    const postings: JournalInsert["postings"] = [];
    const common = {
      description: null,
      currency: invoice.currency,
      exchangeRate: invoice.exchangeRate,
    };
    let gain = payment
      ? exchangeGain({ amount: cleared, exchangeRate: payment.exchangeRate, invoice, valuation })
      : 0n;
    let tax = 0n;

    for (const [index, share] of shares.entries()) {
      const amount = amounts[index] ?? 0n;
      if (amount === 0n) continue;
      const {
        vatRateId,
        total,
        setOff,
        alreadyReceivedPaymentsTotal,
        vat: { due, alreadyReceivedAmount },
      } = share;
      postings.push(
        ...clearPosting({
          posting: {
            ...common,
            accountId: receivable.accountId,
            debit: 0n,
            credit: amount,
            vatRateId: this._shareVatRateId({ invoice, vatRateId }),
          },
          settled: setOff + alreadyReceivedPaymentsTotal,
          valuation,
        }),
      );

      if (!vat || due === 0n) continue;
      const realized =
        divideAndRoundToNearest({
          value: (alreadyReceivedPaymentsTotal + amount) * due,
          divisor: total,
        }) - alreadyReceivedAmount;
      if (realized <= 0n) continue;

      tax += realized;
      postings.push(
        ...clearPosting({
          posting: {
            ...common,
            accountId: vat.accounts.remunerationReceived.accountId,
            debit: realized,
            credit: 0n,
            vatRateId,
          },
          settled: alreadyReceivedAmount,
          valuation,
        }),
      );
      if (payment) {
        postings.push({
          ...common,
          accountId: vat.accounts.taxDue.accountId,
          debit: 0n,
          credit: realized,
          vatRateId,
          exchangeRate: payment.exchangeRate,
        });
        gain -= exchangeGain({
          amount: realized,
          exchangeRate: payment.exchangeRate,
          invoice,
          valuation,
        });
      }
    }

    return {
      postings,
      gain,
      net: cleared - tax,
      excess: paid - cleared,
      fullyPaid: cleared === outstanding,
    };
  }
}
