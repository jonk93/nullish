import qrcode from "qrcode-generator";
import { isNullish, type Nullable } from "@usenullish/nullish-common";
import {
  isPaymentWallet,
  toWalletAmount,
  WALLET_CHAINS,
  WALLET_CURRENCY,
  WALLET_PAY_URL,
} from "@usenullish/nullish-schema/db";
import { CURRENCY_ICONS } from "@usenullish/nullish-assets/currencies";
import type { Records } from "@usenullish/nullish-schema/records";

type Invoice = Records["Billing"]["Invoices"]["Select"];
type BankRelation = Records["Core"]["BankRelations"]["Select"];

// Without its fixed size, so that it fills the box the template gives it.
const ICON = (CURRENCY_ICONS[WALLET_CURRENCY] ?? "").replace(
  'width="128" height="128"',
  'width="100%" height="100%"',
);

export interface FrankencoinPayment {
  icon: string;
  qr: string;
  url: string;
  amount: bigint;
  address: string;
  chain: string;
  reference: string;
}

export const buildFrankencoinPayment = ({
  invoice: { paymentReference, currency },
  wallet,
  remaining,
}: {
  invoice: Pick<Invoice, "paymentReference" | "currency">;
  wallet: Pick<BankRelation, "walletAddress" | "walletChainId" | "walletSavings" | "currency">;
  remaining: bigint;
}): Nullable<FrankencoinPayment> => {
  const amount = toWalletAmount({ currency, amount: remaining });
  if (
    isNullish(paymentReference) ||
    !isPaymentWallet(wallet) ||
    isNullish(amount) ||
    amount <= 0n
  ) {
    return null;
  }

  const { walletAddress, walletChainId } = wallet;
  const { name: chain } = WALLET_CHAINS[walletChainId];

  const params = new URLSearchParams({
    recipient: walletAddress,
    chain: chain.toLowerCase(),
    amount: `${amount}`,
    reference: paymentReference,
  });

  const url = `${WALLET_PAY_URL}?${params}`;

  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();

  return {
    icon: ICON,
    qr: qr.createSvgTag({ scalable: true, margin: 0 }),
    url,
    amount,
    address: walletAddress,
    chain,
    reference: paymentReference,
  };
};
