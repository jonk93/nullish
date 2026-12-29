import { Link } from "react-router";
import { Plus } from "lucide-react";
import { PurchaseStatus } from "@usenullish/nullish-schema/db";
import { Button } from "~/ui/components/button";
import { WriteGuard } from "~/components/auth/guards/write-guard";
import { FilterSelect, FilterText, ListFilters } from "~/components/core/list-filters";
import { useOrganization } from "~/context/contexts/organization.context";
import { BillingPath } from "~/navigation";
import { useI18n } from "~/kit/i18n/i18n.context";

export const PurchasesToolbar = () => {
  const { i18n } = useI18n();
  const organization = useOrganization();

  return (
    <div className="flex flex-wrap items-end justify-between gap-2">
      <ListFilters>
        <FilterText name="search" label={i18n.purchases.label.search} />
        <FilterSelect
          name="status"
          label={i18n.core.label.status}
          defaultValue={PurchaseStatus.OPEN}
          options={[
            { value: "all", label: i18n.core.label.all },
            ...Object.values(PurchaseStatus).map((value) => ({
              value,
              label: i18n.purchases.status[value],
            })),
          ]}
        />
      </ListFilters>

      <WriteGuard>
        <Button
          nativeButton={false}
          render={
            <Link
              to={BillingPath.create({ organizationId: organization.id }).to({
                path: "/purchases/new",
              })}
            />
          }
        >
          <Plus />
          {i18n.purchases.action.create}
        </Button>
      </WriteGuard>
    </div>
  );
};
