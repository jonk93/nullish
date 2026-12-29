import type { Route } from "./+types/orgs.$org-id.billing.purchases.$id";
import { Navigate, useRevalidator } from "react-router";
import { isNullish } from "@usenullish/nullish-common";
import { PurchasesServer } from "~/context/server/purchases.server";
import { PurchaseDetails } from "~/components/purchases/details/purchase-details";
import { PurchasePayments } from "~/components/purchases/details/purchase-payments";
import { JournalFiles } from "~/components/journal/files/journal-files";
import { useOrganization } from "~/context/contexts/organization.context";
import type { BreadcrumbHandle } from "~/kit/router/route-handle";
import { BillingPath } from "~/navigation";

export const handle: BreadcrumbHandle = {
  breadcrumb: {
    back: ({ organizationId }) => BillingPath.create({ organizationId }).to({ path: "/purchases" }),
    label: ({ i18n }) => i18n.purchases.text.details,
  },
};

export const loader = async (args: Route.LoaderArgs) => {
  const server = PurchasesServer.create();
  const [purchase, matches] = await Promise.all([
    server.getPurchase(args),
    server.listMovementMatches(args),
  ]);

  return { summary: purchase?.purchase, matches: matches?.data ?? [] };
};

const PurchasePage = ({ loaderData }: Route.ComponentProps) => {
  const organization = useOrganization();
  const { revalidate } = useRevalidator();
  const { summary, matches } = loaderData;

  if (isNullish(summary) || summary.purchase.organizationId !== organization.id) {
    return (
      <Navigate
        to={BillingPath.create({ organizationId: organization.id }).to({ path: "/purchases" })}
        replace
      />
    );
  }

  return (
    <div key={summary.purchase.id} className="flex flex-col gap-8">
      <PurchaseDetails summary={summary} />

      <JournalFiles
        key={summary.purchase.journalEntryId}
        files={summary.files}
        journalEntryId={summary.purchase.journalEntryId}
        onChanged={() => void revalidate()}
      />

      <PurchasePayments summary={summary} matches={matches} />
    </div>
  );
};

// /orgs/:orgId/billing/purchases/:id
export default PurchasePage;
