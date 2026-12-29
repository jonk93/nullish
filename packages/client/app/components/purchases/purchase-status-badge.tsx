import type { Api } from "@usenullish/nullish-schema/server";
import { PurchaseStatus } from "@usenullish/nullish-schema/db";
import { Badge } from "~/ui/components/badge";
import { useI18n } from "~/kit/i18n/i18n.context";

export const PurchaseStatusBadge = ({
  status,
}: {
  status: Api["Purchases"]["Client"]["Purchase"]["status"];
}) => {
  const { i18n } = useI18n();

  return (
    <Badge variant={status === PurchaseStatus.OPEN ? "outline" : "secondary"}>
      {i18n.purchases.status[status]}
    </Badge>
  );
};
