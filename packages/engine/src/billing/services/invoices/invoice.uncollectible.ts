import { type InvoiceDataShare, InvoiceService, type InvoiceServiceArgs } from "./_invoice";
import {
  assertNonNullish,
  divideAndRoundToNearest,
  isArrayAtLeastOne,
  nonNullish,
  type Result,
  tryCatch,
} from "@usenullish/nullish-common";
import type { Tx } from "@usenullish/nullish-db";
import type { Composites } from "@usenullish/nullish-schema/composites";
import { type Records } from "@usenullish/nullish-schema/records";
import {
  InvoiceStatus,
  RATE_SCALE_IN_PERCENT,
  VatType,
  InvoiceJournalEntryType,
} from "@usenullish/nullish-schema/db";
import { listVatRatesWithGeneratedPostings } from "../../../ledger/_helpers/journal-vat";
import { parseRate } from "../../../_utils/vat";
import { balanceInvoicePostings, loadInvoiceValuation } from "../../_helpers/invoice-currency";
import { insertInvoiceJournalEntry } from "../../_helpers/invoice-journal";
import { type Services, ServicesSchema } from "@usenullish/nullish-schema/services";

type Invoice = Records["Billing"]["Invoices"]["Select"];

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
        const { validOn } =
          ServicesSchema.InvoicesSchema.UncollectibleInvoiceArgsSchema.parse(args);
        const invoice = await this._loadInvoice({ tx });
        this._assertInvoiceStatus({ invoice, status: InvoiceStatus.OPEN });

        const { organizationId, id: invoiceId, currency, exchangeRate } = invoice;
        const [postings, systemAccounts, methods, valuation] = await Promise.all([
          this._loadPostings({ tx, invoiceId }),
          this._loadSystemAccounts({ tx, organizationId }),
          this._loadVatMethods({ tx, invoice }),
          loadInvoiceValuation({ tx, invoice }),
        ]);
        const {
          debtor: receivable,
          bad_debts: badDebts,
          rounding_differences: rounding,
        } = systemAccounts;
        assertNonNullish(receivable, `Organization ${organizationId} has no debtor system account`);
        assertNonNullish(
          badDebts,
          `Organization ${organizationId} has no bad_debts system account`,
        );
        assertNonNullish(
          rounding,
          `Organization ${organizationId} has no rounding_differences system account`,
        );

        const vatAccounts = this._assertAndMapVatSystemAccounts({
          systemAccounts,
          organizationId,
          methods,
          invoice,
          postings,
        });
        const accounts = { receivable };
        const data = this._assertAndMapInvoiceData({
          invoice,
          invoiceAccounts: accounts,
          postings,
          vatAccounts,
        });
        const { postings: writeOff, net } = this._prepareSettlement({
          invoice,
          data: { ...data, accounts },
          valuation,
        });
        const reversals =
          vatAccounts.type === "vat-agreed"
            ? await this.#agreedTaxReversals({
                tx,
                invoice,
                postings: postings.invoice,
                shares: data.shares,
                taxDueId: systemAccounts.vat_tax_due?.accountId,
              })
            : [];
        writeOff.push(...reversals);
        const loss = reversals.reduce((amount, row) => amount - row.debit, net);
        if (loss > 0n) {
          writeOff.push({
            accountId: badDebts.accountId,
            debit: loss,
            credit: 0n,
            vatRateId: null,
            description: null,
            currency,
            exchangeRate,
          });
        }

        const {
          entry: { id: journalEntryId },
        } = await this._createJournal({
          tx,
          journal: {
            entry: { organizationId, validOn: validOn ?? new Date(), reference: null },
            postings: balanceInvoicePostings({ postings: writeOff, valuation, rounding }),
          },
        });
        await insertInvoiceJournalEntry({
          tx,
          organizationId,
          journalEntryId,
          invoiceId,
          entryType: InvoiceJournalEntryType.UNCOLLECTIBLE,
        });
        return this._updateInvoiceStatus({ tx, invoiceId, status: InvoiceStatus.UNCOLLECTIBLE });
      });
    });
  }

  // Agreed VAT was declared at issue. Reverse only the unpaid gross of each
  // taxable share, using the same basis as the declaration's Box 235.
  async #agreedTaxReversals({
    tx,
    invoice,
    postings,
    shares,
    taxDueId,
  }: {
    tx: Tx;
    invoice: Invoice;
    postings: Records["Ledger"]["Postings"]["Select"][];
    shares: InvoiceDataShare[];
    taxDueId: string | undefined;
  }): Promise<Composites["Journal"]["Insert"]["postings"]> {
    const { organizationId, currency, exchangeRate } = invoice;
    assertNonNullish(taxDueId, `Organization ${organizationId} has no vat_tax_due system account`);
    const vatRateIds = postings
      .filter(({ accountId, credit }) => accountId === taxDueId && credit > 0n)
      .map(({ vatRateId }) => vatRateId ?? invoice.vatRateId)
      .filter(nonNullish);
    if (!isArrayAtLeastOne(vatRateIds)) return [];

    const rates = await listVatRatesWithGeneratedPostings({ tx, organizationId, vatRateIds });
    const byRate = new Map(shares.map((share) => [share.vatRateId, share]));
    return rates.flatMap(({ id, type, rate, netRate }) => {
      const share = byRate.get(id);
      if (!share) return [];
      const amount = share.total - share.alreadyReceivedPaymentsTotal;
      const effective = type === VatType.SALES_TAX_DUE;
      const percent = parseRate(effective ? rate : (netRate ?? 0));
      const debit = divideAndRoundToNearest({
        value: amount * percent,
        divisor: effective ? RATE_SCALE_IN_PERCENT + percent : RATE_SCALE_IN_PERCENT,
      });
      return debit > 0n
        ? [
            {
              accountId: taxDueId,
              debit,
              credit: 0n,
              vatRateId: id,
              description: null,
              currency,
              exchangeRate,
            },
          ]
        : [];
    });
  }
}
