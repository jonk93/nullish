import { isNullish, nonNullish } from "@usenullish/nullish-common";
import {
  DocumentType,
  InvoiceStatus,
  isPaymentWallet,
  toWalletAmount,
  WALLET_CURRENCY,
} from "@usenullish/nullish-schema/db";
import type { Api } from "@usenullish/nullish-schema/server";
import { PdfTemplateFields } from "~/components/core/pdf-template-fields";
import { Button } from "~/ui/components/button";
import { Field, FieldGroup } from "~/ui/components/field";
import { InvoicePaymentAccountField } from "../form/invoice-payment-account-field";
import { useInvoice, useInvoiceAmounts } from "~/context/contexts/invoice.context";
import { useI18n } from "~/kit/i18n/i18n.context";
import { buildFormSubmit } from "~/kit/utils/form.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

export const PdfInvoiceForm = ({
  onAction,
  pending,
  templates,
  contents,
  language,
  bankRelations,
}: {
  onAction: (payload: FormData) => void;
  pending: boolean;
  templates: Api["DocumentTemplates"]["Client"]["GetDocumentTemplatesResponse"]["data"];
  contents: Api["TemplateContents"]["Client"]["GetTemplateContentsResponse"]["data"];
  language: Api["TemplateContents"]["Client"]["TemplateContent"]["language"];
  bankRelations: Api["BankRelations"]["Client"]["GetBankRelationsResponse"]["data"];
}) => {
  const { i18n } = useI18n();
  const { status, currency } = useInvoice();
  const {
    balance: { remaining },
  } = useInvoiceAmounts();
  const wallets =
    status === InvoiceStatus.OPEN &&
    remaining > 0n &&
    nonNullish(toWalletAmount({ currency, amount: remaining }))
      ? bankRelations.filter(isPaymentWallet)
      : [];
  const accounts = bankRelations.filter(({ walletAddress }) => isNullish(walletAddress));

  return (
    <form onSubmit={buildFormSubmit({ onAction })} className="mx-auto w-full max-w-2xl py-10">
      <FieldGroup>
        <PdfTemplateFields
          type={DocumentType.INVOICE}
          templates={templates}
          contents={contents}
          language={language}
        />

        <InvoicePaymentAccountField
          name="bankRelationId"
          relations={accounts}
          testId={testIds.invoices.pdfBankRelation}
        />

        {wallets.length > 0 && (
          <InvoicePaymentAccountField
            name="walletRelationId"
            relations={wallets}
            // An invoice in ZCHF is paid to a wallet: with a single one there is nothing to choose.
            preselectedId={
              currency === WALLET_CURRENCY && wallets.length === 1 ? wallets[0]?.id : undefined
            }
          />
        )}

        <Field>
          <Button type="submit" disabled={pending}>
            {pending ? i18n.invoices.state.generating : i18n.invoices.action.print}
          </Button>
        </Field>
      </FieldGroup>
    </form>
  );
};
