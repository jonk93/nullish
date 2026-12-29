import type { Route } from "./+types/orgs.$org-id.billing.purchases._index";
import { PurchasesServer } from "~/context/server/purchases.server";
import { PurchasesTable } from "~/components/purchases/list/purchases-table";
import { PurchasesToolbar } from "~/components/purchases/list/purchases-toolbar";
import { useI18n } from "~/kit/i18n/i18n.context";

export const loader = async (args: Route.LoaderArgs) => {
  const { searchParams } = new URL(args.request.url);

  return {
    purchases: await PurchasesServer.create().listPurchases(args),
    // Without a status, what waits for a payment, in its two kinds.
    inbox: !searchParams.has("status"),
  };
};

const PurchasesPage = ({ loaderData }: Route.ComponentProps) => {
  const { i18n } = useI18n();
  const purchases = loaderData.purchases?.data ?? [];

  return (
    <div className="flex flex-col gap-8">
      <PurchasesToolbar />

      {loaderData.inbox ? (
        <>
          <PurchasesTable
            title={i18n.purchases.text.inbox_paid_title}
            purchases={purchases.filter(({ purchase }) => purchase.paid)}
          />
          <PurchasesTable
            title={i18n.purchases.text.inbox_invoices_title}
            purchases={purchases.filter(({ purchase }) => !purchase.paid)}
          />
        </>
      ) : (
        <PurchasesTable purchases={purchases} />
      )}
    </div>
  );
};

// /orgs/:orgId/billing/purchases
export default PurchasesPage;
