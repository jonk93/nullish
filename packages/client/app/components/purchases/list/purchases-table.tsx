import { Link } from "react-router";
import { Paperclip } from "lucide-react";
import { isNullish } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/components/table";
import { Amount } from "~/components/core/amount";
import { PurchaseStatusBadge } from "~/components/purchases/purchase-status-badge";
import { useOrganization } from "~/context/contexts/organization.context";
import { BillingPath } from "~/navigation";
import { useFormatDate } from "~/kit/format/date.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";

type PurchaseSummary = Api["Purchases"]["Client"]["PurchaseSummary"];

export const PurchasesTable = ({
  title,
  purchases,
}: {
  title?: string;
  purchases: PurchaseSummary[];
}) => {
  const { i18n } = useI18n();
  const formatDate = useFormatDate();
  const organization = useOrganization();
  const path = BillingPath.create({ organizationId: organization.id });

  return (
    <section className="flex flex-col gap-2">
      {title && <h2 className="text-xs font-medium">{title}</h2>}

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{i18n.purchases.label.issued_on}</TableHead>
            <TableHead>{i18n.purchases.label.supplier}</TableHead>
            <TableHead>{i18n.purchases.label.description}</TableHead>
            <TableHead>{i18n.purchases.label.due_on}</TableHead>
            <TableHead className="text-right">{i18n.core.label.amount}</TableHead>
            <TableHead className="text-right">{i18n.purchases.label.remaining}</TableHead>
            <TableHead>{i18n.files.label.title}</TableHead>
            <TableHead>{i18n.core.label.status}</TableHead>
          </TableRow>
        </TableHeader>

        <TableBody>
          {purchases.length === 0 ? (
            <TableRow>
              <TableCell colSpan={8} className="text-muted-foreground">
                {i18n.purchases.text.empty}
              </TableCell>
            </TableRow>
          ) : (
            purchases.map(({ purchase, remaining, files }) => (
              <TableRow key={purchase.id}>
                <TableCell>{formatDate(purchase.issuedOn)}</TableCell>
                <TableCell className="whitespace-normal">
                  <Link
                    to={path.to({ path: `/purchases/${purchase.id}` })}
                    className="underline underline-offset-2"
                  >
                    {purchase.supplier}
                  </Link>
                </TableCell>
                <TableCell className="whitespace-normal">{purchase.description}</TableCell>
                <TableCell>
                  {isNullish(purchase.dueOn) ? null : formatDate(purchase.dueOn)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  <Amount amount={purchase.amount} currencyCode={purchase.currency} />
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  <Amount amount={remaining} currencyCode={purchase.currency} />
                </TableCell>
                <TableCell>
                  {files.length > 0 && (
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <Paperclip className="size-3" />
                      {files.length}
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  <PurchaseStatusBadge status={purchase.status} />
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </section>
  );
};
