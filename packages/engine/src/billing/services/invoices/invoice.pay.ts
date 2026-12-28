import { type InvoiceServiceArgs } from "./_invoice";
import { nonNullish, type Result, tryCatch } from "@usenullish/nullish-common";
import { type Records } from "@usenullish/nullish-schema/records";
import { type Services } from "@usenullish/nullish-schema/services";
import { InvoiceWithPaymentService } from "./_invoice.with-payment";
import { EngineError } from "../../../errors";

type Invoice = Records["Billing"]["Invoices"]["Select"];

class InvalidPaymentAccountError extends EngineError {}

export class PayInvoiceService extends InvoiceWithPaymentService {
  private constructor(args: InvoiceServiceArgs) {
    super(args);
  }

  static create(args: InvoiceServiceArgs): PayInvoiceService {
    return new this(args);
  }

  pay(args: Services["Invoices"]["Pay"]["Args"]): Promise<Result<Invoice>> {
    return this._withViewRefresh(async () => {
      return await this.#pay(args);
    });
  }

  #pay(args: Services["Invoices"]["Pay"]["Args"]): Promise<Result<Invoice>> {
    return tryCatch(async () => {
      return await this._withAuth(async (tx) => {
        const context = await this._loadPaymentContext({
          tx,
          invoice: await this._loadInvoice({ tx }),
          bankRelationId: args.bankRelationId,
        });
        const { bankRelation } = context;
        if (
          nonNullish(bankRelation) &&
          (bankRelation.walletSavings || bankRelation.currency !== args.currency)
        ) {
          throw new InvalidPaymentAccountError(
            "Select a bank account in the invoice currency or reconcile the incoming payment instead",
          );
        }

        const { invoice } = await this._pay({ ...args, tx, context });
        return invoice;
      });
    });
  }
}
