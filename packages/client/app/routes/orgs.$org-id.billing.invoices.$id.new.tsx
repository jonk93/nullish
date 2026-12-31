import type { Route } from "./+types/orgs.$org-id.billing.invoices.$id.new";
import { SystemAccountsServer } from "~/context/server/accounts-system.server";
import { loadVatAndPeriod } from "~/context/loaders/vat-period.loader.server";
import { NewLine } from "~/components/billing/invoices/new/new-line";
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

export const loader = async (args: Route.LoaderArgs) => {
  const [vat, accounts] = await Promise.all([
    loadVatAndPeriod(args),
    SystemAccountsServer.create().listSystemAccountsByPurpose({ args }),
  ]);
  return { ...vat, accounts };
};

const NewLinesPage = ({ loaderData }: Route.ComponentProps) => {
  return (
    <NewLine
      systemAccounts={loaderData.accounts?.data ?? []}
      vatRates={loaderData.rates?.data ?? []}
      vatMethods={loaderData.methods?.data ?? []}
      periods={loaderData.periods?.data ?? []}
    />
  );
};

// /orgs/:orgId/invoices/$id/new
export default NewLinesPage;
