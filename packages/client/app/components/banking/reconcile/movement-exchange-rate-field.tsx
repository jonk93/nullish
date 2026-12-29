import { useId } from "react";
import type { Api } from "@usenullish/nullish-schema/server";
import {
  EXCHANGE_RATE_DECIMALS,
  WALLET_CURRENCY,
  WALLET_PARITY,
} from "@usenullish/nullish-schema/db";
import { Field, FieldLabel } from "~/ui/components/field";
import { Input } from "~/ui/components/input";
import { useOptionalAccountingSettings } from "~/context/contexts/accounting-settings.context";
import { useI18n } from "~/kit/i18n/i18n.context";
import { NO_SPIN_BUTTON_CLASS } from "~/kit/utils/input.utils";

export const walletExchangeRate = (currency: string, baseCurrency?: string) =>
  currency === WALLET_CURRENCY && baseCurrency === WALLET_PARITY.baseCurrency
    ? WALLET_PARITY.exchangeRate
    : undefined;

// Left empty for the user to state, except for ZCHF in an organization which keeps its books in CHF,
// where WALLET_PARITY is suggested.
export const MovementExchangeRateField = ({
  movement: { currency },
  rate,
}: {
  movement: Api["BankMovements"]["Client"]["BankMovement"];
  rate?: { value: string; onChange: (rate: string) => void };
}) => {
  const { i18n } = useI18n();
  const accountingSettings = useOptionalAccountingSettings();
  const exchangeRateId = useId();

  const baseCurrency = accountingSettings?.baseCurrency;

  if (currency === baseCurrency) {
    return null;
  }

  return (
    <Field>
      <FieldLabel htmlFor={exchangeRateId}>
        {i18n.core.label.exchange_rate} ({currency}/{baseCurrency})
      </FieldLabel>
      <Input
        id={exchangeRateId}
        name="exchangeRate"
        type="number"
        step={10 ** -EXCHANGE_RATE_DECIMALS}
        min={10 ** -EXCHANGE_RATE_DECIMALS}
        className={NO_SPIN_BUTTON_CLASS}
        value={rate?.value}
        onChange={rate ? (event) => rate.onChange(event.target.value) : undefined}
        defaultValue={rate ? undefined : walletExchangeRate(currency, baseCurrency)}
        required
      />
    </Field>
  );
};
