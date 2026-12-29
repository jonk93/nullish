import type { Route } from "./+types/orgs.$org-id.banking.new";
import { BankRelationsServer } from "~/context/server/bank-relations.server";
import { useOrganization } from "~/context/contexts/organization.context";
import { NewBankRelation } from "~/components/banking/new/new-bank-relation";
import type { RouteHandle } from "~/kit/router/route-handle";
import { BankingPath } from "~/navigation";

export const handle: RouteHandle = {
  permission: { write: true },
  breadcrumb: {
    back: ({ organizationId }) => BankingPath.create({ organizationId }).to(),
    label: ({ i18n }) => i18n.bank_relations.text.create_title,
  },
};

export const loader = async (args: Route.LoaderArgs) => {
  const bankRelations = await BankRelationsServer.create().listAllBankRelations(args);

  return { bankRelations: bankRelations?.data ?? [] };
};

const NewBankRelationPage = ({ loaderData }: Route.ComponentProps) => {
  const { id: organizationId } = useOrganization();

  return (
    <NewBankRelation organizationId={organizationId} bankRelations={loaderData.bankRelations} />
  );
};

// /orgs/:orgId/banking/new
export default NewBankRelationPage;
