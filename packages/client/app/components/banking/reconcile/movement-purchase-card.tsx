import { useId, useState } from "react";
import { Link } from "react-router";
import type { Api } from "@usenullish/nullish-schema/server";
import { MovementDetails } from "~/components/banking/reconcile/movement-details";
import { IgnoreMovement } from "~/components/banking/reconcile/ignore-movement";
import { SettlePurchaseForm } from "~/components/purchases/settle/settle-purchase-form";
import { Amount } from "~/components/core/amount";
import { Badge } from "~/ui/components/badge";
import { Button } from "~/ui/components/button";
import { Card, CardContent } from "~/ui/components/card";
import { Separator } from "~/ui/components/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { useOrganization } from "~/context/contexts/organization.context";
import { BillingPath } from "~/navigation";
import { useFormatDate } from "~/kit/format/date.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";

type BankMovement = Api["BankMovements"]["Client"]["BankMovement"];
type PurchaseMatch = Api["Purchases"]["Client"]["PurchaseMatch"];

export const MovementPurchaseCard = ({
  movement,
  bankRelation,
  matches,
  onDone,
  onRejectSuggestion,
}: {
  movement: BankMovement;
  bankRelation: Api["BankRelations"]["Client"]["BankRelation"];
  matches: [PurchaseMatch, ...PurchaseMatch[]];
  onDone: (movementId: BankMovement["id"]) => void;
  onRejectSuggestion: (movementId: BankMovement["id"]) => void;
}) => {
  const { i18n } = useI18n();
  const formatDate = useFormatDate();
  const organization = useOrganization();
  const selectId = useId();
  const [ignoreOpen, setIgnoreOpen] = useState(false);
  const [purchaseId, setPurchaseId] = useState(matches[0].purchase.id);

  const { purchase, remaining, reasons } =
    matches.find((match) => match.purchase.id === purchaseId) ?? matches[0];

  const items = matches.map(({ purchase: { id, supplier, issuedOn } }) => ({
    value: id,
    label: `${supplier} · ${formatDate(issuedOn)}`,
  }));

  return (
    <Card>
      <CardContent className="grid grid-cols-1 gap-6 md:grid-cols-[1fr_auto_1fr]">
        <div className="flex flex-col gap-3">
          <MovementDetails movement={movement} bankRelation={bankRelation} />

          <div className="mt-auto flex flex-wrap justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setIgnoreOpen(true)}>
              {i18n.bank_movements.action.ignore}
            </Button>
          </div>
        </div>

        <Separator className="mx-0 md:hidden" />
        <Separator
          orientation="vertical"
          className="mx-0 hidden md:block data-[orientation=vertical]:h-auto"
        />

        <div className="flex flex-col gap-3 text-xs">
          {matches.length > 1 ? (
            <Select
              items={items}
              value={purchaseId}
              onValueChange={(id) => setPurchaseId(id as string)}
            >
              <SelectTrigger
                id={selectId}
                className="w-full"
                aria-label={i18n.bank_movements.label.purchase}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {items.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Link
              to={BillingPath.create({ organizationId: organization.id }).to({
                path: `/purchases/${purchase.id}`,
              })}
              className="font-medium underline underline-offset-2"
            >
              {i18n.bank_movements.label.purchase} · {purchase.supplier}
            </Link>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            <dt className="text-muted-foreground">{i18n.purchases.label.issued_on}</dt>
            <dd>{formatDate(purchase.issuedOn)}</dd>
            <dt className="text-muted-foreground">{i18n.purchases.label.remaining}</dt>
            <dd className="tabular-nums">
              <Amount amount={remaining} currencyCode={purchase.currency} />
            </dd>
          </dl>

          <div className="flex flex-wrap gap-1">
            {reasons.map((reason) => (
              <Badge key={reason} variant="outline">
                {i18n.purchases.reason[reason]}
              </Badge>
            ))}
          </div>

          <SettlePurchaseForm
            key={purchase.id}
            movement={movement}
            purchase={purchase}
            remaining={remaining}
            onDone={() => onDone(movement.id)}
            secondaryAction={(pending) => (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => onRejectSuggestion(movement.id)}
              >
                {i18n.bank_movements.action.not_this_purchase}
              </Button>
            )}
          />
        </div>
      </CardContent>

      <IgnoreMovement
        bankMovementId={movement.id}
        open={ignoreOpen}
        onOpenChange={setIgnoreOpen}
        onIgnored={() => onDone(movement.id)}
      />
    </Card>
  );
};
