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

// Left empty for the user to state, except for ZCHF in an organization which keeps its books in CHF,
// where WALLET_PARITY is suggested.
export const MovementExchangeRateField = ({
  movement: { currency },
  defaultValue,
}: {
  movement: Api["BankMovements"]["Client"]["BankMovement"];
  // A rate already known, e.g. the one of the purchase the movement pays in its own currency.
  defaultValue?: number;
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
        defaultValue={
          defaultValue ??
          (currency === WALLET_CURRENCY && baseCurrency === WALLET_PARITY.baseCurrency
            ? WALLET_PARITY.exchangeRate
            : undefined)
        }
        required
      />
    </Field>
  );
};
