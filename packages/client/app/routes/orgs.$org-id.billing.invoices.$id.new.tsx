import type { Route } from "./+types/orgs.$org-id.billing.invoices.$id.new";
import { loadVatAndPeriod } from "~/context/loaders/vat-period.loader.server";
import { NewLine } from "~/components/billing/invoices/new/new-line";
import { useInvoice } from "~/context/contexts/invoice.context";
import { useOrganization } from "~/context/contexts/organization.context";
import type { RouteHandle } from "~/kit/router/route-handle";
import { BillingPath } from "~/navigation";

export const handle: RouteHandle = {
  permission: { write: true },
  breadcrumb: {
    back: ({ organizationId, params }) =>
      BillingPath.create({ organizationId }).to({ path: `/invoices/${params.id ?? ""}` }),
    label: ({ i18n }) => i18n.lines.action.create,
  },
};

export const loader = async (args: Route.LoaderArgs) => await loadVatAndPeriod(args);

const NewLinesPage = ({ loaderData }: Route.ComponentProps) => {
  const { id: organizationId } = useOrganization();
  const invoice = useInvoice();

  return (
    <NewLine
      organizationId={organizationId}
      invoice={invoice}
      vatRates={loaderData.rates?.data ?? []}
      vatMethods={loaderData.methods?.data ?? []}
      periods={loaderData.periods?.data ?? []}
    />
  );
};

// /orgs/:orgId/invoices/$id/new
export default NewLinesPage;
