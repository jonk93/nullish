import {
  type InvoiceData,
  InvoiceService,
  type InvoiceServiceArgs,
  type InvoiceSystemAccounts,
  type InvoiceVatAccounts,
  type JournalInsertEntryWithOrgId,
  type JournalInsertWithOrgId,
} from "./_invoice";
import {
  assertNonNullish,
  isNullish,
  type Option,
  type Result,
  tryCatch,
} from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import {
  InvoiceStatus,
  InvoiceJournalEntryType,
  SystemAccountPurpose,
} from "@usenullish/nullish-schema/db";
import type { Composites } from "@usenullish/nullish-schema/composites";
import { insertInvoiceJournalEntry } from "../../_helpers/invoice-journal";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";

type Invoice = Records["Billing"]["Invoices"]["Select"];

type PostingSelect = Records["Ledger"]["Postings"]["Select"];
type PostingsSelect = PostingSelect[];

type JournalInsertPostings = Composites["Journal"]["Insert"]["postings"];
type JournalInsertPosting = JournalInsertPostings[number];

type SystemAccount = Records["Ledger"]["SystemAccounts"]["Select"];
type SystemAccountsByPurpose = Record<SystemAccountPurpose, Option<SystemAccount>>;

interface UncollectibleSystemAccounts extends InvoiceSystemAccounts {
  badDebts: SystemAccount;
}

interface UncollectibleData extends InvoiceData {
  accounts: UncollectibleSystemAccounts;
}

interface PrepareUncollectibleJournalArgs {
  invoice: Invoice;
  uncollectibleData: UncollectibleData;
}

export class UncollectibleInvoiceService extends InvoiceService {
  private constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  static create(args: InvoiceServiceArgs): UncollectibleInvoiceService {
    return new this(args);
  }

  writeOff(args: Services["Invoices"]["Uncollectible"]["Args"]): Promise<Result<Invoice>> {
    return this._withViewRefresh(async () => {
      return await this.#writeOff(args);
    });
  }

  #writeOff(args: Services["Invoices"]["Uncollectible"]["Args"]): Promise<Result<Invoice>> {
    return tryCatch(async () => {
      return await this._withAuthAndStream(async (tx) => {
        // 0. Validate the arguments
        const uncollectibleArgs =
          ServicesSchema.InvoicesSchema.UncollectibleInvoiceArgsSchema.parse(args);

        // 1. Load the invoice
        const invoice = await this._loadInvoice({ tx });

        // 2. Invoice must be open to be written off
        this._assertInvoiceStatus({ invoice, status: InvoiceStatus.OPEN });

        // 3. Load invoice postings (opening + payment postings)
        const postings = await this._loadPostings({
          tx,
          invoiceId: invoice.id,
        });

        // 4. Load system accounts & VAT methods and rate
        const [systemAccounts, methods] = await Promise.all([
          this._loadSystemAccounts({
            tx,
            organizationId: invoice.organizationId,
          }),
          this._loadVatMethods({ tx, invoice }),
        ]);

        // 5. Assert & map uncollectible & VAT system accounts separately
        const uncollectibleAccounts = this.#assertAndMapSystemAccounts({
          systemAccounts,
          organizationId: invoice.organizationId,
        });

        const vatAccounts = this._assertAndMapVatSystemAccounts({
          systemAccounts,
          organizationId: invoice.organizationId,
          methods,
          invoice,
          postings,
        });

        // 6. Map uncollectible balances & remaining unrealized VAT
        const uncollectibleData = this.#assertAndMapUncollectibleData({
          invoice,
          uncollectibleAccounts,
          vatAccounts,
          postings,
        });

        // 7. Prepare uncollectible journal entry
        const journal = this.#prepareJournal({
          invoice,
          uncollectibleData,
          ...uncollectibleArgs,
        });

        // 8. Create journal entry
        const {
          entry: { id: createdJournalId },
        } = await this._createJournal({ journal, tx });

        // 9. Record uncollectible journal link
        await insertInvoiceJournalEntry({
          tx,
          organizationId: invoice.organizationId,
          journalEntryId: createdJournalId,
          invoiceId: invoice.id,
          entryType: InvoiceJournalEntryType.UNCOLLECTIBLE,
        });

        // 10. Update status to "Uncollectible"
        return this._updateInvoiceStatus({
          tx,
          invoiceId: invoice.id,
          status: InvoiceStatus.UNCOLLECTIBLE,
        });
      });
    });
  }

  #assertAndMapSystemAccounts({
    systemAccounts: { debtor: accountsReceivable, bad_debts: badDebts },
    organizationId,
  }: {
    systemAccounts: SystemAccountsByPurpose;
    organizationId: Invoice["organizationId"];
  }): UncollectibleSystemAccounts {
    assertNonNullish(
      accountsReceivable,
      `Organization ${organizationId} has no debtor system account`,
    );

    assertNonNullish(badDebts, `Organization ${organizationId} has no bad_debts system account`);

    return {
      receivable: accountsReceivable,
      badDebts,
    };
  }

  #assertAndMapUncollectibleData({
    invoice,
    uncollectibleAccounts,
    vatAccounts,
    postings,
  }: {
    invoice: Invoice;
    uncollectibleAccounts: UncollectibleSystemAccounts;
    vatAccounts: InvoiceVatAccounts;
    postings: { invoice: PostingsSelect; payments: PostingsSelect };
  }): UncollectibleData {
    return {
      ...this._assertAndMapInvoiceData({
        invoice,
        invoiceAccounts: uncollectibleAccounts,
        postings,
        vatAccounts,
      }),
      accounts: uncollectibleAccounts,
    };
  }

  #prepareJournal({
    invoice,
    uncollectibleData,
    validOn,
  }: PrepareUncollectibleJournalArgs & {
    validOn?: Services["Invoices"]["Uncollectible"]["Args"]["validOn"];
  }): JournalInsertWithOrgId {
    const { organizationId } = invoice;

    const entry: JournalInsertEntryWithOrgId = {
      organizationId,
      validOn: validOn ?? new Date(),
      reference: null,
    };

    return {
      entry,
      postings: this.#prepareJournalPostings({
        invoice,
        uncollectibleData,
      }),
    };
  }

  /**
   * Each share (VAT rate) of the invoice is written off on its own: what remains of its receivable is
   * cleared and its VAT not yet realized is taken back. The loss is what is left, VAT excluded.
   */
  #prepareJournalPostings({
    invoice,
    uncollectibleData: {
      shares,
      accounts: {
        receivable: { accountId: accountsReceivableId },
        badDebts: { accountId: badDebtsAccountId },
      },
      vat,
    },
  }: PrepareUncollectibleJournalArgs): JournalInsertPostings {
    const common: Pick<JournalInsertPosting, "description" | "currency" | "exchangeRate"> = {
      description: null,
      currency: invoice.currency,
      exchangeRate: invoice.exchangeRate,
    };

    const writeOffs = shares.map(
      ({
        vatRateId,
        total,
        alreadyReceivedPaymentsTotal,
        vat: { due, alreadyReceivedAmount },
      }) => ({
        vatRateId,
        remainingReceivable:
          total > alreadyReceivedPaymentsTotal ? total - alreadyReceivedPaymentsTotal : 0n,
        unrealizedVatToReverse: due > alreadyReceivedAmount ? due - alreadyReceivedAmount : 0n,
      }),
    );

    const netBadDebtLoss = writeOffs.reduce(
      (loss, { remainingReceivable, unrealizedVatToReverse }) =>
        loss + remainingReceivable - unrealizedVatToReverse,
      0n,
    );

    const clearReceivablePostings: JournalInsertPostings = writeOffs.map(
      ({ vatRateId, remainingReceivable }) => ({
        ...common,
        accountId: accountsReceivableId,
        debit: 0n,
        credit: remainingReceivable,
        vatRateId: this._shareVatRateId({ invoice, vatRateId }),
      }),
    );

    const badDebtExpensePosting: JournalInsertPosting = {
      ...common,
      accountId: badDebtsAccountId,
      debit: netBadDebtLoss,
      credit: 0n,
      vatRateId: null,
    };

    const reverseUnrealizedVatPostings: JournalInsertPostings = isNullish(vat)
      ? []
      : writeOffs.map(({ vatRateId, unrealizedVatToReverse }) => ({
          ...common,
          accountId: vat.accounts.remunerationReceived.accountId,
          debit: unrealizedVatToReverse,
          credit: 0n,
          vatRateId,
        }));

    return [
      ...clearReceivablePostings,
      badDebtExpensePosting,
      ...reverseUnrealizedVatPostings,
    ].filter(({ debit, credit }) => debit > 0n || credit > 0n);
  }
}
