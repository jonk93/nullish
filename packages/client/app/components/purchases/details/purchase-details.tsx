import { useState } from "react";
import { Link, useRevalidator } from "react-router";
import { isNullish, nonNullish } from "@usenullish/nullish-common";
import type { Api } from "@usenullish/nullish-schema/server";
import { PurchaseStatus } from "@usenullish/nullish-schema/db";
import { Button } from "~/ui/components/button";
import { DropdownMenuItem } from "~/ui/components/dropdown-menu";
import { Amount } from "~/components/core/amount";
import { MoreActions } from "~/components/core/more-actions";
import { WriteGuard } from "~/components/auth/guards/write-guard";
import { PurchaseStatusBadge } from "~/components/purchases/purchase-status-badge";
import { VoidPurchase } from "~/components/purchases/details/void-purchase";
import { useOrganization } from "~/context/contexts/organization.context";
import { useOptionalAccounts } from "~/context/contexts/accounts.context";
import { AccountingPath, BillingPath } from "~/navigation";
import { useAccountName } from "~/kit/data/accounts.hooks";
import { useFormatDate } from "~/kit/format/date.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";

export const PurchaseDetails = ({
  summary: { purchase, settled, remaining },
}: {
  summary: Api["Purchases"]["Client"]["PurchaseSummary"];
}) => {
  const { i18n } = useI18n();
  const formatDate = useFormatDate();
  const organization = useOrganization();
  const accounts = useOptionalAccounts();
  const accountName = useAccountName();
  const { revalidate } = useRevalidator();
  const [voidOpen, setVoidOpen] = useState(false);

  const account = (id: string) => {
    const found = accounts?.find((candidate) => candidate.id === id);
    return isNullish(found) ? null : `${found.code} ${accountName(found)}`;
  };

  const amount = (value: bigint) => <Amount amount={value} currencyCode={purchase.currency} />;

  const rows = [
    { label: i18n.purchases.label.description, value: purchase.description },
    {
      label: i18n.purchases.label.kind,
      value: purchase.paid ? i18n.purchases.label.kind_paid : i18n.purchases.label.kind_invoice,
    },
    { label: i18n.purchases.label.issued_on, value: formatDate(purchase.issuedOn) },
    {
      label: i18n.purchases.label.due_on,
      value: isNullish(purchase.dueOn) ? null : formatDate(purchase.dueOn),
    },
    { label: i18n.purchases.label.amount, value: amount(purchase.amount) },
    { label: i18n.purchases.label.settled, value: settled > 0n ? amount(settled) : null },
    {
      label: i18n.purchases.label.remaining,
      value: purchase.status === PurchaseStatus.OPEN ? amount(remaining) : null,
    },
    {
      label: i18n.core.label.exchange_rate,
      value: purchase.exchangeRate === 1 ? null : purchase.exchangeRate,
    },
    { label: i18n.purchases.label.expense_account, value: account(purchase.expenseAccountId) },
    { label: i18n.purchases.label.clearing_account, value: account(purchase.clearingAccountId) },
    { label: i18n.purchases.label.payment_reference, value: purchase.paymentReference },
  ];

  const journalPath = (journalEntryId: string) =>
    AccountingPath.create({ organizationId: organization.id }).to({
      path: `/journal/${journalEntryId}`,
    });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h1 className="text-xs font-medium">{purchase.supplier}</h1>
          <PurchaseStatusBadge status={purchase.status} />
        </div>

        <div className="flex items-center gap-2">
          <WriteGuard>
            {purchase.status !== PurchaseStatus.VOID && (
              <Button
                variant="outline"
                nativeButton={false}
                render={
                  <Link
                    to={BillingPath.create({ organizationId: organization.id }).to({
                      path: `/purchases/${purchase.id}/edit`,
                    })}
                  />
                }
              >
                {i18n.core.action.edit}
              </Button>
            )}
          </WriteGuard>

          <MoreActions>
            <DropdownMenuItem render={<Link to={journalPath(purchase.journalEntryId)} />}>
              {i18n.purchases.action.open_journal}
            </DropdownMenuItem>
            {nonNullish(purchase.voidJournalEntryId) && (
              <DropdownMenuItem render={<Link to={journalPath(purchase.voidJournalEntryId)} />}>
                {i18n.purchases.action.open_void_journal}
              </DropdownMenuItem>
            )}
            <WriteGuard>
              {purchase.status === PurchaseStatus.OPEN && settled === 0n && (
                <DropdownMenuItem onClick={() => setVoidOpen(true)}>
                  {i18n.purchases.action.void}
                </DropdownMenuItem>
              )}
            </WriteGuard>
          </MoreActions>
        </div>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
        {rows
          .filter(({ value }) => nonNullish(value))
          .map(({ label, value }) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="tabular-nums">{value}</dd>
            </div>
          ))}
      </dl>

      <VoidPurchase
        purchaseId={purchase.id}
        open={voidOpen}
        onOpenChange={setVoidOpen}
        onVoided={() => void revalidate()}
      />
    </div>
  );
};
