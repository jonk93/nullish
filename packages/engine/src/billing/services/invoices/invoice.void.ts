import { InvoiceService, type InvoiceServiceArgs, type JournalInsertWithOrgId } from "./_invoice";
import { priceReversal } from "../../_helpers/invoice-currency";
import { EngineError } from "../../../errors";
import { listAllLines } from "../../_helpers/lines";
import { type Result, tryCatch } from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import type { Tx } from "@usenullish/nullish-db";
import {
  InvoiceLineType,
  InvoiceStatus,
  InvoiceJournalEntryType,
} from "@usenullish/nullish-schema/db";
import type { Composites } from "@usenullish/nullish-schema/composites";
import {
  insertInvoiceJournalEntry,
  listInvoiceJournalEntries,
} from "../../_helpers/invoice-journal";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type JournalEntrySelect = Records["Ledger"]["JournalEntries"]["Select"];
type PostingSelect = Records["Ledger"]["Postings"]["Select"];

type JournalInsertPostings = Composites["Journal"]["Insert"]["postings"];

export class VoidInvoiceService extends InvoiceService {
  private constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  static create(args: InvoiceServiceArgs): VoidInvoiceService {
    return new this(args);
  }

  void(args: Services["Invoices"]["Void"]["Args"]): Promise<Result<Invoice>> {
    return this._withViewRefresh(async () => {
      return await this.#void(args);
    });
  }

  #void(args: Services["Invoices"]["Void"]["Args"]): Promise<Result<Invoice>> {
    return tryCatch(async () => {
      return await this._withAuthAndStream(async (tx) => {
        const voidArgs = ServicesSchema.InvoicesSchema.VoidInvoiceArgsSchema.parse(args);

        const invoice = await this._loadInvoice({ tx });

        if (invoice.status !== InvoiceStatus.PAID) {
          this._assertInvoiceStatus({ invoice, status: InvoiceStatus.OPEN });
        }
        await this.#assertNoPayments({ tx, invoiceId: invoice.id });
        if (invoice.status === InvoiceStatus.PAID) {
          // A full offset marks the invoice paid without a payment to unapply.
          const lines = await listAllLines({ tx, invoiceId: invoice.id });
          if (!lines.some((line) => line.type === InvoiceLineType.SETOFF)) {
            throw new EngineError(
              "Only an invoice settled entirely by set-offs can be voided while paid.",
            );
          }
          await this._updateInvoiceStatus({
            tx,
            invoiceId: invoice.id,
            status: InvoiceStatus.OPEN,
          });
        }

        const invoiceJournal = await this._loadInvoiceOpeningJournal({
          tx,
          invoiceId: invoice.id,
        });

        const postings = await this._loadJournalPostings({
          tx,
          journalId: invoiceJournal.id,
        });

        const journal = this.#prepareReversingJournal({
          invoice,
          postings,
          ...voidArgs,
        });

        journal.postings = await priceReversal({ tx, invoice, postings: journal.postings });

        const {
          entry: { id: createdJournalId },
        } = await this._createJournal({ journal, tx });

        await this.#recordVoid({
          tx,
          organizationId: invoice.organizationId,
          journalEntryId: createdJournalId,
          invoiceId: invoice.id,
        });

        return this._updateInvoiceStatus({
          tx,
          invoiceId: invoice.id,
          status: InvoiceStatus.VOID,
        });
      });
    });
  }

  async #assertNoPayments({ tx, invoiceId }: { tx: Tx; invoiceId: Invoice["id"] }): Promise<void> {
    const payments = await listInvoiceJournalEntries({
      tx,
      invoiceId,
      entryType: InvoiceJournalEntryType.PAYMENT,
    });

    if (payments.length)
      throw new EngineError(`Invoice ${invoiceId} has existing payments and cannot be voided`);
  }

  #prepareReversingJournal({
    invoice: { organizationId },
    postings,
    validOn,
  }: {
    invoice: Invoice;
    postings: PostingSelect[];
    validOn?: Services["Invoices"]["Void"]["Args"]["validOn"];
  }): JournalInsertWithOrgId {
    const reversedPostings: JournalInsertPostings = postings.map(
      ({ id, journalEntryId, createdAt, updatedAt, version, debit, credit, ...rest }) => ({
        ...rest,
        description: null,
        debit: credit,
        credit: debit,
      }),
    );

    return {
      entry: {
        organizationId,
        validOn: validOn ?? new Date(),
        reference: null,
      },
      postings: reversedPostings,
    };
  }

  async #recordVoid({
    organizationId,
    journalEntryId,
    invoiceId,
    tx,
  }: {
    organizationId: Invoice["organizationId"];
    journalEntryId: JournalEntrySelect["id"];
    invoiceId: Invoice["id"];
    tx: Tx;
  }): Promise<void> {
    await insertInvoiceJournalEntry({
      tx,
      organizationId,
      journalEntryId,
      invoiceId,
      entryType: InvoiceJournalEntryType.VOID,
    });
  }
}
