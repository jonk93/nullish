import { useState } from "react";
import { BankingPath } from "~/navigation";
import { useOrganization } from "~/context/contexts/organization.context";
import { Link, useRevalidator } from "react-router";
import type { Api } from "@usenullish/nullish-schema/server";
import { Amount } from "~/components/core/amount";
import { WriteGuard } from "~/components/auth/guards/write-guard";
import { SettlePurchaseForm } from "~/components/purchases/settle/settle-purchase-form";
import { Badge } from "~/ui/components/badge";
import { Button } from "~/ui/components/button";
import { Card, CardContent } from "~/ui/components/card";
import { useFormatDate } from "~/kit/format/date.hooks";
import { useI18n } from "~/kit/i18n/i18n.context";

type PurchaseSummary = Api["Purchases"]["Client"]["PurchaseSummary"];
type MovementMatch = Api["Purchases"]["Client"]["MovementMatch"];

// What has paid the purchase, and the movements which could pay what remains due.
export const PurchasePayments = ({
  summary: { purchase, remaining, settlements },
  matches,
}: {
  summary: PurchaseSummary;
  matches: MovementMatch[];
}) => {
  const { i18n } = useI18n();
  const formatDate = useFormatDate();
  const banking = BankingPath.create({ organizationId: useOrganization().id });
  const { revalidate } = useRevalidator();
  const [selectedId, setSelectedId] = useState<string>();

  return (
    <div className="flex flex-col gap-6 text-xs">
      {settlements.length > 0 && (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium">{i18n.purchases.label.payments}</h2>

          <ul className="flex flex-col gap-1">
            {settlements.map(({ id, amount, bookedOn, bankRelationId, movementId }) => (
              <li key={id} className="flex items-center gap-2 tabular-nums">
                <Link
                  className="underline underline-offset-2"
                  to={banking.to({ path: `/${bankRelationId}/movements/${movementId}` })}
                >
                  {formatDate(bookedOn)}
                </Link>
                <Amount amount={amount} currencyCode={purchase.currency} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {purchase.status === "open" && (
        <section className="flex flex-col gap-2">
          <h2 className="font-medium">{i18n.purchases.label.candidates}</h2>

          {matches.length === 0 && (
            <p className="text-muted-foreground">{i18n.purchases.text.no_candidates}</p>
          )}

          {matches.map(({ movement, reasons }) => (
            <Card key={movement.id}>
              <CardContent className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-muted-foreground">{formatDate(movement.bookedOn)}</span>
                  <span className="font-medium tabular-nums">
                    <Amount amount={movement.amount} currencyCode={movement.currency} />
                  </span>
                  <span>{movement.counterpartyName ?? movement.description}</span>
                  {reasons.map((reason) => (
                    <Badge key={reason} variant="outline">
                      {i18n.purchases.reason[reason]}
                    </Badge>
                  ))}

                  <WriteGuard>
                    {selectedId !== movement.id && (
                      <Button
                        className="ml-auto"
                        variant="outline"
                        onClick={() => setSelectedId(movement.id)}
                      >
                        {i18n.purchases.action.settle}
                      </Button>
                    )}
                  </WriteGuard>
                </div>

                {selectedId === movement.id && (
                  <SettlePurchaseForm
                    movement={movement}
                    suggestions={[{ purchase, remaining, reasons: [] }]}
                    onDone={() => {
                      setSelectedId(undefined);
                      void revalidate();
                    }}
                    secondaryAction={(pending) => (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={pending}
                        onClick={() => setSelectedId(undefined)}
                      >
                        {i18n.core.action.cancel}
                      </Button>
                    )}
                  />
                )}
              </CardContent>
            </Card>
          ))}
        </section>
      )}
    </div>
  );
};
