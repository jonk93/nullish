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
  isNullish,
  nonNullish,
  type Nullable,
  type Nullish,
  type Option,
} from "@usenullish/nullish-common";
import { getJournalEntry, listPostings } from "../../../ledger/_helpers/journal";
import { type Composites } from "@usenullish/nullish-schema/composites";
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
    return await getSystemAccounts(args);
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
    invoice: { id: invoiceId, vatRateId: invoiceVatRateId },
    postings: { invoice: invoicePostings, payments: paymentsPostings },
    vatAccounts,
  }: {
    invoiceAccounts: InvoiceSystemAccounts;
    invoice: Invoice;
    postings: { invoice: PostingsSelect; payments: PostingsSelect };
    vatAccounts: InvoiceVatAccounts;
  }): InvoiceData {
    const vat = vatAccounts.type === "vat-received" ? { accounts: vatAccounts.accounts } : null;

    const receivablePostings = invoicePostings.filter(
      ({ accountId }) => accountId === accountsReceivableId,
    );

    assertArrayAtLeastOne(
      receivablePostings,
      `No debtor posting found on invoice ${invoiceId}'s journal entry`,
    );

    const sum = ({
      postings,
      accountId,
      vatRateId,
    }: {
      postings: PostingsSelect;
      accountId: Option<PostingSelect["accountId"]>;
      vatRateId: Invoice["vatRateId"];
    }): { debit: bigint; credit: bigint } =>
      postings
        .filter(
          (posting) =>
            posting.accountId === accountId &&
            (posting.vatRateId ?? invoiceVatRateId) === vatRateId,
        )
        .reduce(
          (total, { debit, credit }) => ({
            debit: total.debit + debit,
            credit: total.credit + credit,
          }),
          { debit: 0n, credit: 0n },
        );

    const vatRateIds = [
      ...new Set(receivablePostings.map(({ vatRateId }) => vatRateId ?? invoiceVatRateId)),
    ];

    const shares = vatRateIds.map((vatRateId): InvoiceDataShare => {
      // What the client owed when the invoice was opened: the total of the share minus its set-offs.
      const receivable = sum({
        postings: invoicePostings,
        accountId: accountsReceivableId,
        vatRateId,
      });

      // We cumulate the amount using the debtor credits rather than bank debits,
      // so overpayments stored in short-term debts don't count as invoice payments.
      const received = sum({
        postings: paymentsPostings,
        accountId: accountsReceivableId,
        vatRateId,
      });

      return {
        vatRateId,
        total: receivable.debit - receivable.credit,
        alreadyReceivedPaymentsTotal: received.credit,
        vat: {
          due: sum({
            postings: invoicePostings,
            accountId: vat?.accounts.remunerationReceived.accountId,
            vatRateId,
          }).credit,
          alreadyReceivedAmount: sum({
            postings: paymentsPostings,
            accountId: vat?.accounts.taxDue.accountId,
            vatRateId,
          }).credit,
        },
      };
    });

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
}
