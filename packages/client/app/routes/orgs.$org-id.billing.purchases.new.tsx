import type { Route } from "./+types/orgs.$org-id.billing.purchases.new";
import { ApiSchema } from "@usenullish/nullish-schema/server";
import { redirect } from "react-router";
import { canPayPurchase, purchaseDefaults, type PurchaseDefaults } from "~/lib/utils/purchase";
import { isNullish } from "@usenullish/nullish-common";
import { BankRelationsServer } from "~/context/server/bank-relations.server";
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

const defaultsFromMovement = async (args: Route.LoaderArgs): Promise<PurchaseDefaults> => {
  const movementId = new URL(args.request.url).searchParams.get("movementId");
  if (isNullish(movementId)) return {};
  const organizationId = args.params["org-id"];
  if (isNullish(organizationId)) throw new Response(null, { status: 404 });

  const back = BillingPath.create({ organizationId }).to({ path: "/purchases" });
  if (!ApiSchema.BankMovements.BankMovementSchema.shape.id.safeParse(movementId).success)
    throw redirect(back);
  const result = await BankMovementsServer.create().getMovement({
    ...args,
    params: { ...args.params, "movement-id": movementId },
  });
  const movement = result?.bankMovement;
  if (!movement || movement.organizationId !== organizationId) throw redirect(back);

  const relation = await BankRelationsServer.create().getBankRelation({
    ...args,
    params: { ...args.params, id: movement.bankRelationId },
  });
  const bank = relation?.bankRelation;
  if (!bank || !canPayPurchase(movement, bank)) throw redirect(back);
  return purchaseDefaults(movement, bank);
};

export const loader = async (args: Route.LoaderArgs) => {
  const [defaults, vat] = await Promise.all([defaultsFromMovement(args), loadVatAndPeriod(args)]);
  return { defaults, ...vat };
};

const NewPurchasePage = ({ loaderData }: Route.ComponentProps) => {
  const { id: organizationId } = useOrganization();

  return (
    <NewPurchase
      key={loaderData.defaults.movementId}
      organizationId={organizationId}
      defaults={loaderData.defaults}
      vatRates={loaderData.rates?.data ?? []}
      vatMethods={loaderData.methods?.data ?? []}
      periods={loaderData.periods?.data ?? []}
    />
  );
};

// /orgs/:orgId/billing/purchases/new
export default NewPurchasePage;
