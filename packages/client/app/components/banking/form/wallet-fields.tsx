import { useId, useState } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import { WALLET_CHAIN_IDS, WALLET_CHAINS } from "@usenullish/nullish-schema/db";
import { Field, FieldLabel } from "~/ui/components/field";
import { Checkbox } from "~/ui/components/checkbox";
import { Input } from "~/ui/components/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/ui/components/select";
import { useI18n } from "~/kit/i18n/i18n.context";
import { testId } from "~/kit/tests/test.utils";
import { testIds } from "~/kit/tests/test-ids.constants";

const CHAINS = WALLET_CHAIN_IDS.map((chainId) => ({
  value: `${chainId}`,
  label: WALLET_CHAINS[chainId].name,
}));

const DEFAULT_CHAIN_ID = 1;

export const WalletFields = ({
  bankRelation,
}: {
  bankRelation?: Api["BankRelations"]["Client"]["BankRelation"];
}) => {
  const { i18n } = useI18n();
  const walletAddressId = useId();
  const walletChainId = useId();
  const autoReconcileId = useId();
  const walletSavingsId = useId();

  const [walletSavings, setWalletSavings] = useState(bankRelation?.walletSavings ?? false);

  const [autoReconcile, setAutoReconcile] = useState(bankRelation?.autoReconcile ?? false);

  return (
    <>
      <Field>
        <FieldLabel htmlFor={walletAddressId}>
          {i18n.bank_relations.label.wallet_address}
        </FieldLabel>
        <Input
          id={walletAddressId}
          name="walletAddress"
          defaultValue={bankRelation?.walletAddress ?? ""}
          placeholder="0x…"
          pattern="\s*0x[0-9a-fA-F]{40}\s*"
          title={i18n.bank_relations.text.wallet_address_format}
          autoComplete="off"
          data-1p-ignore
          data-lpignore="true"
          required
          {...testId(testIds.bankRelations.walletAddress)}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={walletChainId}>{i18n.bank_relations.label.wallet_chain}</FieldLabel>
        <Select
          items={CHAINS}
          name="walletChainId"
          defaultValue={`${bankRelation?.walletChainId ?? DEFAULT_CHAIN_ID}`}
          required
        >
          <SelectTrigger id={walletChainId} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CHAINS.map(({ value, label }) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <Field orientation="horizontal">
        {walletSavings && <input type="hidden" name="walletSavings" value="true" />}
        <Checkbox id={walletSavingsId} checked={walletSavings} onCheckedChange={setWalletSavings} />
        <FieldLabel htmlFor={walletSavingsId} className="font-normal">
          {i18n.bank_relations.label.wallet_savings}
        </FieldLabel>
      </Field>

      <Field orientation="horizontal">
        {autoReconcile && <input type="hidden" name="autoReconcile" value="true" />}
        <Checkbox
          id={autoReconcileId}
          checked={autoReconcile}
          onCheckedChange={setAutoReconcile}
          {...testId(testIds.bankRelations.autoReconcile)}
        />
        <FieldLabel htmlFor={autoReconcileId} className="font-normal">
          {i18n.bank_relations.label.auto_reconcile}
        </FieldLabel>
      </Field>
    </>
  );
};
