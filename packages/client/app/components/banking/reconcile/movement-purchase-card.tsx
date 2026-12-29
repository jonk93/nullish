import { useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { MovementDetails } from "~/components/banking/reconcile/movement-details";
import { IgnoreMovement } from "~/components/banking/reconcile/ignore-movement";
import { SettlePurchaseForm } from "~/components/purchases/settle/settle-purchase-form";
import { Button } from "~/ui/components/button";
import { Card, CardContent } from "~/ui/components/card";
import { Separator } from "~/ui/components/separator";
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
  matches: PurchaseMatch[];
  onDone: (movementId: BankMovement["id"]) => void;
  onRejectSuggestion: (movementId: BankMovement["id"]) => void;
}) => {
  const { i18n } = useI18n();
  const [ignoreOpen, setIgnoreOpen] = useState(false);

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
          <SettlePurchaseForm
            movement={movement}
            suggestions={matches}
            onDone={() => onDone(movement.id)}
            secondaryAction={(pending) => (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => onRejectSuggestion(movement.id)}
              >
                {matches.length
                  ? i18n.bank_movements.action.not_this_purchase
                  : i18n.core.action.cancel}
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
