import type { Route } from "./+types/orgs.$org-id.billing.purchases._index";
import { PurchaseKind, purchaseKind, PurchaseStatus } from "@usenullish/nullish-schema/db";
import { Pagination } from "~/components/core/pagination";
import { PurchasesServer } from "~/context/server/purchases.server";
import { PurchasesTable } from "~/components/purchases/list/purchases-table";
import { PurchasesToolbar } from "~/components/purchases/list/purchases-toolbar";
import { useI18n } from "~/kit/i18n/i18n.context";

export const loader = async (args: Route.LoaderArgs) => {
  const { searchParams } = new URL(args.request.url);

  return {
    purchases: await PurchasesServer.create().listPurchases(args),
    // Open purchases are grouped by kind.
    inbox: (searchParams.get("status") ?? PurchaseStatus.OPEN) === PurchaseStatus.OPEN,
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
            purchases={purchases.filter(
              ({ purchase }) => purchaseKind(purchase) === PurchaseKind.PAID_EXPENSE,
            )}
          />
          <PurchasesTable
            title={i18n.purchases.text.inbox_invoices_title}
            purchases={purchases.filter(
              ({ purchase }) => purchaseKind(purchase) === PurchaseKind.INVOICE,
            )}
          />
        </>
      ) : (
        <PurchasesTable purchases={purchases} />
      )}
      <Pagination count={purchases.length} defaultLimit={50} />
    </div>
  );
};

// /orgs/:orgId/billing/purchases
export default PurchasesPage;
