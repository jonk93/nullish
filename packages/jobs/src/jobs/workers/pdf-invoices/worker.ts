import type { Jobs } from "@usenullish/nullish-schema/jobs";
import type { Records } from "@usenullish/nullish-schema/records";
import { assertNonNullish, isNullish, nonNullish } from "@usenullish/nullish-common";
import { InvoiceStatus, isPaymentAccount, isPaymentWallet } from "@usenullish/nullish-schema/db";
import { withDbContext } from "../../../_db";
import { buildFrankencoinPayment } from "./_helpers/frankencoin";
import { buildQrBill } from "./_helpers/qr-bill";
import { buildInvoiceTemplateData } from "./_data";
import { PDF_INVOICES_TEMPLATES, type InvoiceTemplateData } from "@usenullish/nullish-templates";
import {
  DbClients,
  DbCollectionLineSummaries,
  DbInvoiceSummaries,
} from "@usenullish/nullish-engine/billing";
import {
  DbBankRelations,
  DbCollectionVatSettings,
  DbCurrencies,
  DbOrganizations,
  DbVatRates,
} from "@usenullish/nullish-engine/core";
import { PdfTemplate } from "../_services/pdf-template";

type Html = Records["Core"]["TemplateContents"]["Select"]["html"];

export class PdfInvoicesWorker {
  readonly #userId: Jobs["PdfInvoices"]["Payload"]["userId"];
  readonly #invoiceId: Jobs["PdfInvoices"]["Payload"]["invoiceId"];
  readonly #template: Jobs["PdfInvoices"]["Template"];
  readonly #bankRelationId: Jobs["PdfInvoices"]["Payload"]["bankRelationId"];
  readonly #walletRelationId: Jobs["PdfInvoices"]["Payload"]["walletRelationId"];

  private constructor({
    payload: { userId, invoiceId, template, bankRelationId, walletRelationId },
  }: {
    payload: Jobs["PdfInvoices"]["Payload"];
  }) {
    this.#userId = userId;
    this.#invoiceId = invoiceId;
    this.#template = template;
    this.#bankRelationId = bankRelationId;
    this.#walletRelationId = walletRelationId;
  }

  static create(args: { payload: Jobs["PdfInvoices"]["Payload"] }): PdfInvoicesWorker {
    return new this(args);
  }

  async prepare(): Promise<{ html: Html; data: InvoiceTemplateData }> {
    const result = await withDbContext(async (dbContext) => {
      const summaryResult = await DbInvoiceSummaries.create({
        userId: this.#userId,
        db: dbContext.connection,
      }).find({ pKey: this.#invoiceId });

      if (summaryResult.status === "error") {
        return summaryResult;
      }

      const { result: summary } = summaryResult;

      assertNonNullish(
        summary,
        `Unexpected error while preparing PDF: Invoice (ID ${this.#invoiceId}) not found.`,
      );

      const { invoice, amounts } = summary;

      const templateResult = await PdfTemplate.create({
        dbContext,
        userId: this.#userId,
      }).load({
        template: this.#template,
        organizationId: invoice.organizationId,
        defaultTemplates: PDF_INVOICES_TEMPLATES,
      });

      if (templateResult.status === "error") {
        return templateResult;
      }

      const organizationResult = await DbOrganizations.create({
        userId: this.#userId,
        db: dbContext.connection,
      }).find({ pKey: invoice.organizationId });

      if (organizationResult.status === "error") {
        return organizationResult;
      }

      const clientResult = await DbClients.create({
        userId: this.#userId,
        db: dbContext.connection,
      }).find({ pKey: invoice.clientId });

      if (clientResult.status === "error") {
        return clientResult;
      }

      const currencyResult = await DbCurrencies.create({
        userId: this.#userId,
        db: dbContext.connection,
      }).find({ pKey: invoice.currency });

      if (currencyResult.status === "error") {
        return currencyResult;
      }

      const relations = DbBankRelations.create({
        userId: this.#userId,
        db: dbContext.connection,
      });

      const loadRelation = async (id: Jobs["PdfInvoices"]["Payload"]["bankRelationId"]) => {
        if (isNullish(id)) {
          return;
        }
        const relation = await relations.find({ pKey: id });
        if (relation.status === "error") {
          throw relation.err;
        }
        assertNonNullish(relation.result, `Bank relation (ID ${id}) not found.`);
        if (relation.result.organizationId !== invoice.organizationId) {
          throw new Error(
            `Bank relation (ID ${id}) does not belong to the organization of invoice (ID ${invoice.id}).`,
          );
        }
        return relation.result;
      };

      const bankRelation = await loadRelation(this.#bankRelationId);
      if (nonNullish(bankRelation) && !isPaymentAccount(bankRelation)) {
        throw new Error("The selected account cannot receive invoice payments.");
      }
      const walletRelation = await loadRelation(this.#walletRelationId);
      if (nonNullish(walletRelation) && !isPaymentWallet(walletRelation)) {
        throw new Error(`Bank relation (ID ${walletRelation.id}) is not a payment wallet.`);
      }

      const linesResult = await DbCollectionLineSummaries.create({
        userId: this.#userId,
        db: dbContext.connection,
        foreignKeyId: invoice.id,
      }).listAll();

      if (linesResult.status === "error") {
        return linesResult;
      }

      // The VAT rates of the shares of the invoice: its own and those of its lines
      const vatRates = DbVatRates.create({
        userId: this.#userId,
        db: dbContext.connection,
      });

      const vatRateResults = await Promise.all(
        amounts.shares.flatMap(({ vatRateId }) =>
          isNullish(vatRateId) ? [] : [vatRates.find({ pKey: vatRateId })],
        ),
      );

      const vatRateError = vatRateResults.find(({ status }) => status === "error");

      if (vatRateError?.status === "error") {
        return vatRateError;
      }

      const vatSettingsResult = await DbCollectionVatSettings.create({
        userId: this.#userId,
        db: dbContext.connection,
        foreignKeyId: invoice.organizationId,
      }).list({
        pagination: { limit: 1, offset: 0 },
        sort: { field: "createdAt", direction: "asc" },
      });

      if (vatSettingsResult.status === "error") {
        return vatSettingsResult;
      }

      const {
        result: {
          data: [vatSettings],
        },
      } = vatSettingsResult;

      return {
        status: "success" as const,
        result: {
          invoice,
          amounts,
          template: templateResult.result,
          organization: organizationResult.result,
          client: clientResult.result,
          currency: currencyResult.result,
          bankRelation,
          walletRelation,
          lines: linesResult.result,
          vatRates: vatRateResults.flatMap((result) =>
            result.status === "success" && nonNullish(result.result) ? [result.result] : [],
          ),
          vatSettings,
        },
      };
    });

    if (result.status === "error") {
      throw result.err;
    }

    const {
      invoice,
      amounts,
      template: { html, language },
      organization,
      client,
      currency,
      bankRelation,
      walletRelation,
      lines,
      vatRates,
      vatSettings,
    } = result.result;

    assertNonNullish(
      organization,
      `Unexpected error while preparing PDF: Organization (ID ${invoice.organizationId}) not found.`,
    );
    assertNonNullish(
      client,
      `Unexpected error while preparing PDF: Client (ID ${invoice.clientId}) not found.`,
    );
    assertNonNullish(
      currency,
      `Unexpected error while preparing PDF: Currency (code ${invoice.currency}) not found.`,
    );

    const { remaining } = amounts.balance;
    const payable = invoice.status === InvoiceStatus.OPEN && remaining > 0n;
    // Preserve a wallet supplied as the sole bank relation unless explicitly opted out.
    const wallet = this.#walletRelationId === undefined ? bankRelation : walletRelation;
    const frankencoin =
      payable && nonNullish(wallet)
        ? buildFrankencoinPayment({ invoice, wallet, remaining })
        : null;
    const qrBill =
      payable && nonNullish(bankRelation)
        ? buildQrBill({
            language,
            invoice,
            organization,
            client,
            bankRelation,
            currency,
            total: remaining,
          })
        : null;

    const templateData = buildInvoiceTemplateData({
      language,
      invoice,
      amounts,
      organization,
      client,
      bankRelation,
      currency,
      lines,
      vatRates,
      vatSettings,
      qrBill: qrBill?.svg,
      frankencoin,
    });

    return {
      html,
      data: templateData,
    };
  }
}
