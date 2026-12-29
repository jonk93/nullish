import type { Route } from "./+types/orgs.$org-id.billing.purchases.new";
import { isNullish } from "@usenullish/nullish-common";
import { BankMovementsServer } from "~/context/server/bank-movements.server";
import { loadVatAndPeriod } from "~/context/loaders/vat-period.loader.server";
import { useOrganization } from "~/context/contexts/organization.context";
import { NewPurchase } from "~/components/purchases/new/new-purchase";
import type { RouteHandle } from "~/kit/router/route-handle";
import { BillingPath } from "~/navigation";

export const handle: RouteHandle = {
  permission: { write: true },
  breadcrumb: {
    back: ({ organizationId }) => BillingPath.create({ organizationId }).to({ path: "/purchases" }),
    label: ({ i18n }) => i18n.purchases.text.create_title,
  },
};

export const loader = async (args: Route.LoaderArgs) => {
  const movementId = new URL(args.request.url).searchParams.get("movementId");

  // Entered from the movement which paid it: the purchase starts with what the movement says.
  const [movement, { rates, methods, periods }] = await Promise.all([
    isNullish(movementId)
      ? undefined
      : BankMovementsServer.create().getMovement({
          ...args,
          params: { ...args.params, "movement-id": movementId },
        }),
    loadVatAndPeriod(args),
  ]);

  return { movement: movement?.bankMovement, rates, methods, periods };
};

const NewPurchasePage = ({ loaderData }: Route.ComponentProps) => {
  const { id: organizationId } = useOrganization();
  const { movement } = loaderData;

  return (
    <NewPurchase
      organizationId={organizationId}
      defaults={
        isNullish(movement) || movement.amount >= 0n
          ? {}
          : {
              supplier: movement.counterpartyName ?? movement.description ?? undefined,
              issuedOn: movement.bookedOn,
              paid: true,
              amount: -movement.amount,
              currency: movement.currency,
              movementId: movement.id,
            }
      }
      vatRates={loaderData.rates?.data ?? []}
      vatMethods={loaderData.methods?.data ?? []}
      periods={loaderData.periods?.data ?? []}
    />
  );
};

// /orgs/:orgId/billing/purchases/new
export default NewPurchasePage;
