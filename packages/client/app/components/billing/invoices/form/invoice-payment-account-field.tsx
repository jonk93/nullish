import { shortenWithMiddleEllipsis } from "@usenullish/nullish-common";
import { isPaymentWallet, WALLET_CHAINS } from "@usenullish/nullish-schema/db";
import type { Api } from "@usenullish/nullish-schema/server";
import { useId } from "react";
import { useOptionalBillingSettings } from "~/context/contexts/billing-settings.context";
import { useOptionalInvoiceClientBillingSettings } from "~/context/contexts/invoice.context";
import { useI18n } from "~/kit/i18n/i18n.context";
import type { TestId } from "~/kit/tests/test-id";
import { testId } from "~/kit/tests/test.utils";
import { Field, FieldLabel } from "~/ui/components/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";

export const InvoicePaymentAccountField = ({
  name,
  relations,
  preselectedId,
  testId: tid,
}: {
  preselectedId?: Api["BankRelations"]["Client"]["BankRelation"]["id"];
  name: "bankRelationId" | "walletRelationId";
  relations: Api["BankRelations"]["Client"]["GetBankRelationsResponse"]["data"];
  testId?: TestId;
}) => {
  const { i18n } = useI18n();
  const id = useId();
  const billing = useOptionalBillingSettings();
  const client = useOptionalInvoiceClientBillingSettings();
  const defaultId = preselectedId ?? client?.bankRelationId ?? billing?.bankRelationId;
  const wallet = name === "walletRelationId";
  const label = wallet ? i18n.invoices.label.wallet_relation : i18n.invoices.label.bank_relation;
  const items = [
    {
      value: null,
      label: wallet ? i18n.invoices.label.no_wallet_relation : i18n.billing.label.no_bank_relation,
    },
    ...relations.map((relation) => ({
      value: relation.id,
      label: isPaymentWallet(relation)
        ? `${relation.name} · ${WALLET_CHAINS[relation.walletChainId].name} · ${shortenWithMiddleEllipsis({ text: relation.walletAddress })}`
        : relation.name,
    })),
  ];

  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select
        items={items}
        name={name}
        defaultValue={items.find(({ value }) => value === defaultId)?.value ?? null}
      >
        <SelectTrigger id={id} className="w-full" {...testId(tid)}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map(({ value, label }) => (
            <SelectItem key={value ?? ""} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
};
