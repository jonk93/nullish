import type { Route } from "./+types/orgs.$org-id.billing.purchases.$id_.edit";
import { Navigate } from "react-router";
import { isNullish } from "@usenullish/nullish-common";
import { PurchasesServer } from "~/context/server/purchases.server";
import { loadVatAndPeriod } from "~/context/loaders/vat-period.loader.server";
import { PurchaseEdit } from "~/components/purchases/edit/purchase-edit";
import { useOrganization } from "~/context/contexts/organization.context";
import type { RouteHandle } from "~/kit/router/route-handle";
import { BillingPath } from "~/navigation";

export const handle: RouteHandle = {
  permission: { write: true },
  breadcrumb: {
    back: ({ organizationId, params }) =>
      BillingPath.create({ organizationId }).to({ path: `/purchases/${params.id ?? ""}` }),
    label: ({ i18n }) => i18n.purchases.text.edit_title,
  },
};

export const loader = async (args: Route.LoaderArgs) => {
  const [purchase, { rates, methods, periods }] = await Promise.all([
    PurchasesServer.create().getPurchase(args),
    loadVatAndPeriod(args),
  ]);

  return { summary: purchase?.purchase, rates, methods, periods };
};

const PurchaseEditPage = ({ loaderData }: Route.ComponentProps) => {
  const { id: organizationId } = useOrganization();
  const { summary } = loaderData;

  if (
    isNullish(summary) ||
    summary.purchase.organizationId !== organizationId ||
    summary.purchase.status === "void"
  ) {
    return (
      <Navigate to={BillingPath.create({ organizationId }).to({ path: "/purchases" })} replace />
    );
  }

  return (
    <PurchaseEdit
      key={summary.purchase.id}
      organizationId={organizationId}
      summary={summary}
      vatRates={loaderData.rates?.data ?? []}
      vatMethods={loaderData.methods?.data ?? []}
      periods={loaderData.periods?.data ?? []}
    />
  );
};

// /orgs/:orgId/billing/purchases/:id/edit
export default PurchaseEditPage;
