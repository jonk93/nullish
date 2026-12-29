import { useOrganization } from "~/context/contexts/organization.context";
import type { Route } from "./+types/orgs.$org-id.banking.$id_.edit";
import { BankRelationsServer } from "~/context/server/bank-relations.server";
import { isNullish } from "@usenullish/nullish-common";
import { Navigate } from "react-router";
import { BankRelationEdit } from "~/components/banking/edit/bank-relation-edit";
import type { RouteHandle } from "~/kit/router/route-handle";
import { BankingPath } from "~/navigation";

export const handle: RouteHandle = {
  permission: { write: true },
  breadcrumb: {
    back: ({ organizationId, params }) =>
      BankingPath.create({ organizationId }).to({ path: `/${params.id ?? ""}` }),
    label: ({ i18n }) => i18n.bank_relations.text.edit_title,
  },
};

export const loader = async (args: Route.LoaderArgs) => {
  const server = BankRelationsServer.create();
  const [bankRelation, bankRelations] = await Promise.all([
    server.getBankRelation(args),
    server.listAllBankRelations(args),
  ]);

  return { bankRelation: bankRelation?.bankRelation, bankRelations: bankRelations?.data ?? [] };
};

const BankRelationPage = ({ loaderData }: Route.ComponentProps) => {
  const { id: organizationId } = useOrganization();
  const { bankRelation, bankRelations } = loaderData;

  if (isNullish(bankRelation)) {
    return <Navigate to={`/orgs/${organizationId}`} replace />;
  }

  return (
    <BankRelationEdit
      organizationId={organizationId}
      bankRelation={bankRelation}
      bankRelations={bankRelations}
    />
  );
};

// /orgs/:orgId/banking/:id/edit
export default BankRelationPage;
