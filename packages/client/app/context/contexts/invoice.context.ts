import { createContext, useContext } from "react";
import { assertNonNullish, type Option } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";

type InvoiceSummary = Api["InvoiceSummaries"]["Client"]["InvoiceSummary"];

export const InvoiceSummaryContext = createContext<Option<InvoiceSummary>>(undefined);

export const useInvoiceSummary = () => {
  const summary = useContext(InvoiceSummaryContext);
  assertNonNullish(summary);
  return summary;
};

export const useInvoice = () => useInvoiceSummary().invoice;
export const useInvoiceAmounts = () => useInvoiceSummary().amounts;
export const useOptionalInvoiceClientBillingSettings = () =>
  useContext(InvoiceSummaryContext)?.clientBillingSettings;
